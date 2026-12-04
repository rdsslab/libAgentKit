# Decisions

- D1: Domain knowledge (site names, products, intent nouns, file descriptors) is
  config supplied by the host. `src/` ships empty defaults and keeps only
  mechanism vocabulary.
- D2: The harness context is plain in-memory data. The core never reads files;
  `createFileHarnessStore()` in `src/harness-file.js` is the opt-in filesystem
  adapter and the only harness module that imports `node:fs`.
- D3: URL fetches are SSRF-guarded by default (loopback, private, link-local,
  metadata and reserved targets). `allowPrivateNetwork: true` is an explicit
  host opt-in for internal documentation servers.
- D4: `allowedRoots` empty means unrestricted; with one or more roots the working
  directory must be inside at least one of them.
- D5: `src/ia.js` stays as the public facade. Provider internals live in
  `src/providers/core.js`, `src/providers/mcp.js` and `src/providers/adapters.js`,
  re-exported so existing imports keep working.
- D6: Tests act as the host. `tests/helpers/host-policy.js` injects the domain
  vocabulary the library no longer burns in.
- D7: `detectPromptLanguage()` falls back to the shared `detectTextLanguage()`
  so there is a single linguistic dictionary in the kit.
