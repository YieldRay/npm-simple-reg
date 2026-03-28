import { Elysia, t } from "elysia";
import { packTar, createGzipEncoder } from "modern-tar";
import { packuments, tarballs, tokenUsers, sha1Hex, sha512Base64, streamToUint8Array } from "./data";
import type { Manifest, Packument } from "./types";

function origin(url: string) {
  const { protocol, host } = new URL(url);
  return `${protocol}//${host}`;
} 

export const app = new Elysia()

  .onRequest(({ request }) => {
    console.log(`--> ${request.method} ${new URL(request.url).pathname}`);
  })
  .onAfterHandle(({ request, set }) => {
    const status = typeof set.status === "number" ? set.status : 200;
    console.log(`<-- ${request.method} ${new URL(request.url).pathname} ${status}`);
  })
  .onError(({ request, error, set }) => {
    const status = typeof set.status === "number" ? set.status : 500;
    console.error(`ERR ${request.method} ${new URL(request.url).pathname} ${status}`, error);
  })

  // GET /:pkg — npm install, npm view, npm outdated, npm update
  .get("/:pkg", ({ params: { pkg }, set, request }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) {
      set.status = 404;
      return { error: "not found" };
    }
    const base = origin(request.url);
    const versions = Object.fromEntries(
      Object.entries(doc.versions).map(([v, m]) => {
        const filename = `${name}-${v}.tgz`;
        return [v, { ...m, dist: { ...m.dist, tarball: `${base}/${encodeURIComponent(name)}/-/${filename}` } }];
      })
    );
    set.headers["content-type"] = "application/json";
    return { ...doc, versions };
  })

  // GET /:pkg/:version — npm view <pkg>@<version>
  .get("/:pkg/:version", ({ params: { pkg, version }, set, request }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) {
      set.status = 404;
      return { error: "not found" };
    }
    const manifest = doc.versions[version];
    if (!manifest) {
      set.status = 404;
      return { error: "version not found" };
    }
    const filename = `${name}-${version}.tgz`;
    const tarball = `${origin(request.url)}/${encodeURIComponent(name)}/-/${filename}`;
    set.headers["content-type"] = "application/json";
    return { ...manifest, dist: { ...manifest.dist, tarball } };
  })

  // GET /:pkg/-/:file — npm install (tarball download)
  .get("/:pkg/-/:file", ({ params: { file }, set }) => {
    const tarball = tarballs.get(file);
    if (!tarball) {
      set.status = 404;
      return { error: "not found" };
    }
    set.headers["content-type"] = "application/octet-stream";
    return new Response(tarball.buffer as ArrayBuffer);
  })

  // PUT /:pkg — npm publish
  .put(
    "/:pkg",
    async ({ params: { pkg }, body, set, request }) => {
      const name = decodeURIComponent(pkg);

      if (body.name && body.name !== name) {
        set.status = 400;
        return { error: "package name mismatch" };
      }

      const incomingVersions = (body.versions ?? {}) as Record<string, Manifest>;
      const existing = packuments.get(name);
      const existingVersions = existing?.versions ?? {};

      const newVersions = Object.keys(incomingVersions).filter((v) => !existingVersions[v]);
      if (newVersions.length === 0) {
        set.status = 409;
        return { error: "version already exists" };
      }

      for (const version of newVersions) {
        const filename = `${name}-${version}.tgz`;
        const attachment = (body._attachments as Record<string, { data: string }> | undefined)?.[filename];

        let tarball: Uint8Array;
        if (attachment?.data) {
          // npm publish sends base64-encoded tarball in _attachments
          const binary = atob(attachment.data);
          tarball = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) tarball[i] = binary.charCodeAt(i);
        } else {
          // Build a minimal .tgz from the manifest's package.json
          const { name: _n, version: _v, ...rest } = incomingVersions[version];
          const pkgJson = JSON.stringify({ name, version, ...rest });
          const encoded = new TextEncoder().encode(pkgJson);
          const tarBytes = await packTar([
            { header: { name: "package/package.json", size: encoded.length }, body: encoded },
          ]);
          const gzipStream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(tarBytes);
              ctrl.close();
            },
          }).pipeThrough(createGzipEncoder());
          tarball = await streamToUint8Array(gzipStream);
        }

        const shasum = await sha1Hex(tarball);
        const integrity = `sha512-${await sha512Base64(tarball)}`;
        tarballs.set(filename, tarball);

        incomingVersions[version] = {
          ...incomingVersions[version],
          dist: {
            tarball: `${origin(request.url)}/${encodeURIComponent(name)}/-/${filename}`,
            shasum,
            integrity,
          },
        };
      }

      const now = new Date().toISOString();
      const distTags: Record<string, string> = {
        ...(existing?.["dist-tags"] ?? {}),
        ...((body["dist-tags"] as Record<string, string> | undefined) ?? {}),
      };
      if (!distTags.latest) distTags.latest = newVersions[newVersions.length - 1];

      const time: Record<string, string> & { created: string; modified: string } = {
        ...(existing?.time ?? { created: now }),
        modified: now,
      };
      for (const v of newVersions) time[v] = now;

      const updated: Packument = {
        ...(existing ?? { maintainers: [] }),
        name,
        "dist-tags": distTags as { latest: string } & Record<string, string>,
        versions: { ...existingVersions, ...incomingVersions },
        time,
      };

      packuments.set(name, updated);
      set.status = 201;
      return { ok: true };
    },
    {
      body: t.Object(
        {
          name: t.Optional(t.String()),
          versions: t.Optional(t.Any()),
          "dist-tags": t.Optional(t.Any()),
          _attachments: t.Optional(t.Any()),
        },
        { additionalProperties: true },
      ),
    },
  )

  // DELETE /:pkg/-rev/:rev — npm unpublish <pkg>
  .delete("/:pkg/-rev/:rev", ({ params: { pkg }, set }) => {
    const name = decodeURIComponent(pkg);
    if (!packuments.has(name)) {
      set.status = 404;
      return { error: "not found" };
    }
    const doc = packuments.get(name)!;
    for (const version of Object.keys(doc.versions)) {
      tarballs.delete(`${name}-${version}.tgz`);
    }
    packuments.delete(name);
    return { ok: true };
  })

  // DELETE /:pkg/-/:file/-rev/:rev — npm unpublish <pkg>@<version>
  .delete("/:pkg/-/:file/-rev/:rev", ({ params: { pkg, file }, set }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) {
      set.status = 404;
      return { error: "not found" };
    }
    tarballs.delete(file);
    const version = file.slice(name.length + 1).replace(/\.tgz$/, "");
    const { [version]: _, ...remaining } = doc.versions;
    if (Object.keys(remaining).length === 0) {
      packuments.delete(name);
    } else {
      const distTags = { ...doc["dist-tags"] };
      if (distTags.latest === version) distTags.latest = Object.keys(remaining).at(-1)!;
      packuments.set(name, { ...doc, versions: remaining, "dist-tags": distTags as typeof doc["dist-tags"] });
    }
    return { ok: true };
  })

  // GET /-/ping — npm ping
  .get("/-/ping", () => ({}))

  // GET /-/whoami — npm whoami
  .get("/-/whoami", ({ request }) => {
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const username = tokenUsers.get(token) ?? "anonymous";
    return { username };
  })

  // DELETE /-/user/token/:token — npm logout
  .delete("/-/user/token/:token", ({ set }) => {
    set.status = 204;
  })

  // GET /-/package/:pkg/dist-tags — npm dist-tag ls
  .get("/-/package/:pkg/dist-tags", ({ params: { pkg }, set }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) { set.status = 404; return { error: "not found" }; }
    return doc["dist-tags"];
  })

  // PUT /-/package/:pkg/dist-tags/:tag — npm dist-tag add
  .put("/-/package/:pkg/dist-tags/:tag", async ({ params: { pkg, tag }, request, set }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) { set.status = 404; return { error: "not found" }; }
    const version = await request.text();
    const distTags = { ...doc["dist-tags"], [tag]: version.replace(/^"|"$/g, "") };
    packuments.set(name, { ...doc, "dist-tags": distTags as typeof doc["dist-tags"] });
    return distTags;
  })

  // DELETE /-/package/:pkg/dist-tags/:tag — npm dist-tag rm
  .delete("/-/package/:pkg/dist-tags/:tag", ({ params: { pkg, tag }, set }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) { set.status = 404; return { error: "not found" }; }
    if (tag === "latest") { set.status = 400; return { error: "cannot delete latest tag" }; }
    const { [tag]: _, ...distTags } = doc["dist-tags"];
    packuments.set(name, { ...doc, "dist-tags": distTags as typeof doc["dist-tags"] });
    set.status = 204;
  })

  // PUT /:pkg/-rev/:rev — npm deprecate, npm owner
  .put("/:pkg/-rev/:rev", async ({ params: { pkg }, body, set }) => {
    const name = decodeURIComponent(pkg);
    const doc = packuments.get(name);
    if (!doc) { set.status = 404; return { error: "not found" }; }
    const incoming = (body as any).versions as Record<string, Manifest> | undefined;
    if (incoming) {
      const versions = { ...doc.versions };
      for (const [v, m] of Object.entries(incoming)) {
        if (versions[v]) versions[v] = { ...versions[v], deprecated: (m as any).deprecated };
      }
      packuments.set(name, { ...doc, versions });
    }
    return { ok: true };
  },
  { body: t.Object({}, { additionalProperties: true }) })

  // GET /-/npm/v1/user — npm profile get
  .get("/-/npm/v1/user", () => ({ name: "local", email: "local@localhost" }))

  // POST /-/npm/v1/audit/quick — npm audit
  .post("/-/npm/v1/audit/quick", () => ({ advisories: {}, muted: [], metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }, dependencies: 0, devDependencies: 0, optionalDependencies: 0, totalDependencies: 0 } }))

  // GET /-/npm/v1/tokens — npm token list
  .get("/-/npm/v1/tokens", () => ({ objects: [], urls: {} }))

  // POST /-/npm/v1/tokens — npm token create
  .post("/-/npm/v1/tokens", ({ set }) => {
    set.status = 201;
    return { token: "npm-simple-reg:token", key: "npm-simple-reg:token", cidr_whitelist: null, readonly: false, automation: false, created: new Date().toISOString(), updated: new Date().toISOString() };
  })

  // DELETE /-/npm/v1/tokens/token/:id — npm token revoke
  .delete("/-/npm/v1/tokens/token/:id", ({ params: { id }, set }) => {
    tokenUsers.delete(id);
    set.status = 204;
  })

  // PUT /-/user/org.couchdb.user:* — npm login, npm adduser
  .put("/-/user/:couchUser", ({ params: { couchUser }, set }) => {
    const username = couchUser.replace(/^org\.couchdb\.user:/, "");
    const token = `npm-simple-reg:${username}`;
    tokenUsers.set(token, username);
    set.status = 201;
    return { ok: true, token };
  })

  // GET /-/v1/search — npm search
  .get("/-/v1/search", ({ query, request }) => {
    const text = (query.text as string | undefined)?.toLowerCase() ?? "";
    const size = Math.min(Number(query.size ?? 20), 250);
    const from = Number(query.from ?? 0);

    const all = [...packuments.values()];
    const matched = text ? all.filter((p) => p.name.toLowerCase().includes(text)) : all;

    const objects = matched.slice(from, from + size).map((p) => {
      const latestVersion = p["dist-tags"].latest;
      const manifest = p.versions[latestVersion];
      return {
        package: {
          name: p.name,
          version: latestVersion,
          description: manifest?.description ?? "",
          keywords: manifest?.keywords ?? [],
          date: p.time?.[latestVersion] ?? p.time?.modified,
          links: { npm: `${origin(request.url)}/${p.name}` },
        },
      };
    });

    return { objects, total: matched.length, time: new Date().toUTCString() };
  })

  .listen(3000, ({ hostname, port }) => {
    console.log(`Server is running at ${hostname}:${port}`);
  });

export type App = typeof app;
