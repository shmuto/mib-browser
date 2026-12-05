# Design notes

Only what the tests cannot check. Everything else is in the code and `tests/`.

## Memory: keep text off the main thread

- Raw MIB text lives only in the `mibContents` store and node descriptions only in IndexedDB chunks. The main thread holds MIB metadata and the tree structure (nodes carry `descriptionIndex` and an empty `description`). Read text through `src/lib/description-store.ts` and `getMibContent()` / `getMibContents()`; never put it in React state.
- Every string taken out of MIB source (names, syntax, descriptions, new fields) must go through `detachString()` / `collapseWhitespace()` in `mib-parser.ts`. A bare `slice()` result keeps the whole source file alive in V8.
- A new per-node field with few distinct values goes into the packed tree's string table (`tree-codec.ts`), not a per-node string column. Stored trees from older versions must still unpack.

## Rebuild pipeline

- The worker parses, builds and writes `mergedTree`; the main thread sends only file contents the worker has not cached. Moving the write or the parse back to the main thread makes the worker a net loss.
- React state is published from the rebuild result before persisting; never re-read the tree from IndexedDB to populate state.
- A multi-file upload rebuilds once, at the end.
- Full rebuild on every change is deliberate. Incremental tree updates were measured and deferred: the full tree write sets the floor, the stored tree lacks builder metadata (`parentName`, `subid`, orphans), and the correctness risk (a wrong OID or a silently missing node) is high. Re-measure with `bun run bench` before reopening this.

## Parser

- MIB files are user input. Any new regex must stay linear on non-matching input (no `[^;]*?` across unbounded text, line starts as `^[ \t]*` under `/m`); add a scaling test next to the existing ones in `tests/mib-parser.test.ts`.
- Text in comments, `MACRO` bodies and string literals is masked before definitions are matched; match new clauses against the masked copy and slice the original by offset.

## Tree building

- Parent resolution order: same module, then the module named in `IMPORTS`, then seed nodes, then a globally unique name. If a module explicitly imports an anchor, the global fallback is skipped so it never attaches to a same-named node in an unrelated vendor's module; it is reported instead (missing dependency if that module is not loaded, unplaced definition if it is).
- A missing dependency never blocks the rest of the tree: dependents are excluded and the build retries.
