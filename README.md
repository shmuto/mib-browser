# SNMP MIB Browser

**English** | [日本語](./README.ja.md)

A client-side web application for browsing and analyzing SNMP MIB files.

Load any collection of MIB files to inspect them as a single, merged OID tree. Everything runs locally in your browser—no server, no remote uploads, and no account required.

🔗 **Live Demo:** [https://shmuto.github.io/mib-browser/](https://shmuto.github.io/mib-browser/)

---

## Features

- **Folder & multi-file import:** Drop a directory or select files to load MIBs recursively regardless of order.
- **Merged OID tree:** Resolves `IMPORTS` across modules into one unified hierarchy, including SMIv1 `TRAP-TYPE` definitions.
- **Search & filtering:** Search by object name, OID, or description, toggle **Traps only** (`NOTIFICATION-TYPE` / `TRAP-TYPE`), or switch to **Compact view** to collapse single-child chains.
- **Node details:** Inspect OIDs, `MODULE::object` notation, syntax, enumerated values (`INTEGER` / `TEXTUAL-CONVENTION`), notification varbinds, descriptions, and source files.
- **Diagnostics:** Reports missing `IMPORTS` dependencies, unplaced definitions, and field-by-field diffs for conflicting module definitions.
- **Handles large collections:** Parsing and tree building run in a Web Worker, virtualized tree rendering keeps tens of thousands of nodes responsive, and raw MIB text and descriptions stay in IndexedDB until they are viewed, keeping memory use low.

**Supported SMI constructs:** `MODULE-IDENTITY`, `OBJECT-IDENTITY`, `OBJECT IDENTIFIER`, `OBJECT-TYPE`, `TEXTUAL-CONVENTION`, `NOTIFICATION-TYPE`, `TRAP-TYPE`, `OBJECT-GROUP`, `NOTIFICATION-GROUP`, `MODULE-COMPLIANCE`, multi sub-identifier assignments, and root-arc anchors (e.g., IEEE 802.1).

---

## Privacy and analytics

Your MIB files never leave your browser: they are parsed locally and stored only in your browser's IndexedDB.

The public site at [shmuto.github.io/mib-browser](https://shmuto.github.io/mib-browser/) uses [Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/) to count page views. This applies **only to that GitHub Pages deployment**. Local development (`bun run dev`), your own builds, and forks contain no analytics.

- The beacon (`static.cloudflareinsights.com/beacon.min.js`) is added to `index.html` at deploy time and is not part of the app code; the app never passes MIB data to it.
- According to Cloudflare, it sets no cookies and uses no localStorage, and it sends page-load performance data (URL path, referrer, timings, Core Web Vitals). See Cloudflare's [data origin and collection](https://developers.cloudflare.com/web-analytics/data-metrics/data-origin-and-collection/) and [RUM beacon](https://developers.cloudflare.com/speed/observatory/rum-beacon/) docs.
- Content blockers that block the beacon do not affect the app.

For maintainers: the deploy workflow injects the beacon only when the repository variable `CF_BEACON_TOKEN` is set (Settings → Secrets and variables → Actions → Variables). Remove the variable to deploy without analytics.

---

## Development

```bash
bun install
bun run dev        # Start the dev server
bun test           # Run unit tests
bun run typecheck  # Typecheck with tsc --noEmit
bun run build      # Typecheck and build for production into dist/
```

> [!TIP]
> If corrupted browser data ever prevents the app from starting, open it with **`?reset=true`** in the URL to clear IndexedDB.

---

## Development

- [CLAUDE.md](./CLAUDE.md): build, test and benchmark commands.
- [tests/invariants.test.ts](./tests/invariants.test.ts): the architecture rules (module boundaries, worker messages, packed tree format, row height, parser guards), checked in CI.
- [test-data/README.md](./test-data/README.md): test fixtures, the large-corpus generator and in-browser profiling.
- The earlier long-form design documents (architecture, tree construction, performance history) are in the git history at [`511f008`](https://github.com/shmuto/mib-browser/tree/511f008/docs).


---

## License

MIT License
