# TRAX Studio

**Taha Asadi · September 2026 · Archived October 1, 2026** · TypeScript · Electron · Python · Ableton Live

[![Read the TRAX Studio retrospective](preview.jpg)](https://tahaasadi.com/lab/trax-studio/)

[Retrospective](https://tahaasadi.com/lab/trax-studio/) · [Headless workflow](scripts/headless.ts) · [Engine](src/engine/) · [Bridge](bridge/)

A producer lets an assistant change an arrangement, then adds another idea by hand. When they undo the assistant’s work, does their own idea survive?

## Reproduce the rollback

Use Node 24 or 26 and npm in a disposable development directory. The headless test uses a fixture host. You do not need Ableton, a model key or music files.

```sh
npm ci --ignore-scripts
npm run typecheck
node --import tsx scripts/headless.ts
npx vitest run tests/drums.test.ts tests/sections.test.ts tests/material.test.ts tests/context.test.ts tests/decisions.test.ts
```

The headless workflow verifies an edit, reloads state, exercises automation and restores the original clips while retaining a later human addition. It writes a report under `artifacts/`. The source release passed seven headless checks and 59 focused tests using the existing development dependencies. The renderer and desktop bundles also built locally.

```mermaid
flowchart LR
  A[Session snapshot] --> B[Scoped intent]
  B --> C[Edit plan]
  C --> D[Host adapter]
  D --> E[Receipts and readback]
  E --> F[Restore owned edits]
  F --> G[Verify human additions remain]
```

## Why I stopped

The implementation could connect to Ableton, but operating it took too much attention away from making music. I stopped the project rather than equate integration with usefulness. A future test would measure how often producers can audition, compare and reject a suggestion without assistance.

## Scope

This source snapshot comes from the September 20–26 development history of version 0.5.3. Private project studies, training materials, recorded sessions, local import scripts and application packages are excluded. Empty data adapters preserve the interface. The intro fallback test checks that no missing pattern is cited. Historical integration tests may still depend on unavailable data or local applications.

Do not run the native bridge against a working session. The fixture path is the supported demonstration. Read [third-party notices](THIRD_PARTY_NOTICES.md) for bundled dependency attribution.

## License

Original code © 2026 Taha Asadi, released under the [MIT License](LICENSE). Third-party dependencies retain their own terms. Website screenshots and portraits are excluded from the code license.
