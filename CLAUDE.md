# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
bun run main.ts        # start the server (port 3000)
```

No build step — Bun runs TypeScript directly. No test suite exists yet.

To test against a running server manually:
```bash
npm ping --registry http://localhost:3000
npm login --registry http://localhost:3000
npm publish --registry http://localhost:3000
```

Or set `publishConfig.registry` in a package's `package.json` to `http://localhost:3000`.

## Architecture

This is a minimal in-memory npm registry built with [Elysia](https://elysiajs.com/) on Bun.

**`types.ts`** — TypeScript interfaces for the npm registry protocol (`Manifest`, `Packument`, `PackageDist`, etc.), sourced from the npm registry spec.

**`data.ts`** — All in-memory state:
- `packuments`: `Map<name, Packument>` — package metadata
- `tarballs`: `Map<filename, Uint8Array>` — tarball bytes
- `tokenUsers`: `Map<token, username>` — auth tokens
- Utility functions: `sha1Hex`, `sha512Base64`, `streamToUint8Array`, `buildTarball`
- `seed()` pre-populates a `pkg1@1.2.4` package on startup

**`main.ts`** — Elysia HTTP server wiring all npm registry endpoints. Each route has a comment naming the npm CLI command(s) that invoke it. Key behaviors:
- Tarball URLs are dynamically rewritten to point at the current request's origin, so the server works behind any host/port.
- `npm publish` accepts either a base64-encoded tarball in `_attachments` (real npm CLI) or builds a minimal `.tgz` from the manifest if no attachment is present.
- Auth is stateless and permissive: `npm login` always succeeds and issues a token of the form `npm-simple-reg:<username>`. `npm whoami` reads the `Authorization: Bearer` header to look up the username.
- All data is in-memory and lost on restart.
