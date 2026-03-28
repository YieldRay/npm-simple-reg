import { packTar, createGzipEncoder } from "modern-tar";
import type { Packument } from "./types";

// In-memory store: package name -> Packument
export const packuments = new Map<string, Packument>();

// In-memory store: filename (e.g. "pkg1-1.2.4.tgz") -> tarball bytes
export const tarballs = new Map<string, Uint8Array>();

// In-memory store: token -> username
export const tokenUsers = new Map<string, string>();

export async function streamToUint8Array(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

export async function sha1Hex(data: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-1", data.buffer as ArrayBuffer);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function sha512Base64(data: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-512", data.buffer as ArrayBuffer);
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

export async function buildTarball(files: Record<string, string>): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const entries = Object.entries(files).map(([name, content]) => {
    const body = encoder.encode(content);
    return { header: { name, size: body.length }, body };
  });
  // packTar returns raw tar (Uint8Array), then gzip via streaming
  const tarBytes = await packTar(entries);
  const gzipStream = new ReadableStream<Uint8Array>({
    start(ctrl) { ctrl.enqueue(tarBytes); ctrl.close(); },
  }).pipeThrough(createGzipEncoder());
  return streamToUint8Array(gzipStream);
}

async function seed() {
  const name = "pkg1";
  const version = "1.2.4";
  const filename = `${name}-${version}.tgz`;

  const tarball = await buildTarball({
    "package/package.json": JSON.stringify({ name, version, main: "index.js" }),
    "package/index.js": "console.log('Hello from pkg1');",
  });

  const shasum = await sha1Hex(tarball);
  const integrity = `sha512-${await sha512Base64(tarball)}`;

  tarballs.set(filename, tarball);

  const now = new Date().toISOString();
  packuments.set(name, {
    name,
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        name,
        version,
        description: "A sample package",
        main: "index.js",
        maintainers: [],
        dist: {
          tarball: "",
          shasum,
          integrity,
        },
        _id: `${name}@${version}`,
        _nodeVersion: process.version,
        _npmVersion: "10.0.0",
        _npmUser: { name: "admin" },
      },
    },
    maintainers: [],
    time: { created: now, modified: now, [version]: now },
  });
}

seed();
