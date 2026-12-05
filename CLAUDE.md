# mib-browser

Client-only SNMP MIB browser: React 19 + TypeScript, built with Vite, run with Bun.

- `bun install --frozen-lockfile`, then `bun test`, `bun run typecheck`, `bun run build` (CI runs all three).
- `bun run bench` times the parse/build/pack pipeline on a synthetic corpus; run it before and after performance changes.
- Architecture rules are enforced by `tests/invariants.test.ts` and the rest of `tests/`. If one fails, fix the code; don't loosen the check.
- Design notes, where present, live in `docs/`.
