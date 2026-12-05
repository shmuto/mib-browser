# Application Architecture

This document explains how the MIB Browser fits together: what runs where, how a MIB file moves from upload to the rendered tree, and which module owns each piece of state.

> [!NOTE]
> For parsing and 3-pass tree-building internals, see [MIB_TREE_CONSTRUCTION_EN.md](./MIB_TREE_CONSTRUCTION_EN.md). For benchmarks and optimization details, see [PERFORMANCE_EN.md](./PERFORMANCE_EN.md).

## Table of Contents

1. [Overview](#overview)
2. [Module Map](#module-map)
3. [Data Flow](#data-flow)
4. [State Ownership](#state-ownership)
5. [Rendering the Tree](#rendering-the-tree)
6. [Persistence](#persistence)
7. [Error & Conflict Surfaces](#error--conflict-surfaces)

---

## Overview

The application is **entirely client-side**. There is no backend, no API call, and no MIB file ever leaves the browser—the GitHub Pages deployment serves static assets only. All user data lives in the browser's IndexedDB.

```text
┌───────────────────────────────────────────────────────────┐
│  React UI (src/components)                                │
│  file upload · MIB list · tree view · node details        │
└───────────────────────────────────────────────────────────┘
                          │  props / callbacks
                          ▼
┌───────────────────────────────────────────────────────────┐
│  useMibStorage (src/hooks)                                │
│  owns the MIB list, the merged tree, and rebuild cycle    │
└───────────────────────────────────────────────────────────┘
              │                              │
              ▼                              ▼
┌──────────────────────────────┐   ┌──────────────────────────┐
│  Rebuild Worker              │   │  Persistence             │
│  parse · build · write tree  │   │  indexeddb.ts            │
│  mib-parser · mib-tree-      │   │  mib-browser-db          │
│  builder · rebuild.ts        │◀─▶│  (used by both threads)  │
└──────────────────────────────┘   └──────────────────────────┘
```

Heavy work—parsing MIBs, merging them into one OID tree, and persisting that tree—runs in a **Web Worker** so adding or removing files does not freeze the UI. The worker is created on demand and terminated after 10 seconds of idleness, releasing its parse cache. If Web Workers are unavailable, the exact same pipeline falls back to running inline on the main thread.

The main thread deliberately holds as little as possible: MIB metadata and the merged tree's structure. Raw MIB text and node descriptions stay in IndexedDB and are read on demand (source viewer, download, details pane, description search).

**Tech stack:** React 19, TypeScript, Vite, Tailwind CSS, `lucide-react` for icons, and `react-hot-toast` for transient messages. State is managed with standard React state and a single custom hook (`useMibStorage`).

---

## Module Map

### `src/lib` — Pure Logic (No React)

| File | Responsibility |
|---|---|
| `mib-parser.ts` | Parses MIB text into a `ParsedModule` (`IMPORTS`, unresolved objects, `TEXTUAL-CONVENTION`s). Also exports `validateMibContent`, `filterTreeByQuery`, `filterTreeToNotifications`, `flattenTree`, and `countTreeNodes`. |
| `mib-tree-builder.ts` | Merges multiple `ParsedModule`s into a single OID tree (`MibTreeBuilder`, 3-pass). |
| `rebuild.ts` | Full rebuild pipeline as a plain function: parse (with an in-memory `parseCache` keyed by MIB id and a content fingerprint), build, per-file bookkeeping, and persist tree. Runs in the worker or inline. |
| `rebuild-client.ts` | Main-thread bridge to the worker: request/response plumbing, tracking which file contents the worker already caches, loading only the contents it lacks, idle shutdown (`WORKER_IDLE_MS` = 10 s), and the inline fallback. |
| `tree-codec.ts` | Packs a `MibNode[]` tree into a compact columnar format (`PackedMibTree`: string table + flat arrays + TypedArrays) for the worker transfer and for IndexedDB, and unpacks it. Also splits descriptions into chunks of `DESCRIPTION_CHUNK_SIZE` (1024). |
| `description-store.ts` | Main-thread access to node descriptions, which are not held in memory: reads one chunk at a time from IndexedDB for the details pane (`getNodeDescription`) and scans chunks for search (`findDescriptionMatches`). |
| `oid-utils.ts` | `getOidPath` — returns every OID prefix from the root to a target OID. |
| `indexeddb.ts` | Sole owner of IndexedDB access. No other module touches the database directly. |
| `dropped-files.ts` | Walks dropped folders and directory picks (including subdirectories, batch by batch) into files, skipping dotfiles and dot-directories. |
| `storage.ts` | Small utilities (`generateId`, `sanitizeFileName`, `formatFileSize`, `estimateValueByteSize`) and guarded `readSetting` / `writeSetting` helpers for UI preferences. |

### `src/workers`

| File | Responsibility |
|---|---|
| `rebuild.worker.ts` | Runs `rebuild.ts` off the main thread. Posts the finished tree back immediately as a packed tree (TypedArray buffers transferred, not copied), then persists it to IndexedDB and posts a completion signal. |

### `src/hooks`

| File | Responsibility |
|---|---|
| `useMibStorage.ts` | Single source of truth for stored MIB metadata and the merged tree. Owns upload (single file, batch, pasted text), delete, clear, and `rebuildAllTrees`. |

### `src/components`

| Component | Responsibility |
|---|---|
| `FileUploader` | Drop zone, file/folder pickers, multi-file upload progress bar (reading → saving → rebuilding), and "paste from text" entry point. Delegates folder traversal to `dropped-files.ts` and multi-file uploads to `uploadMibs`. |
| `SavedMibsList` | Stored-file list with filtering, sorting, multi-select, and bulk delete/download. |
| `MibTreeView` | Virtualized tree view: flattens visible branches and renders only the viewport window. |
| `TreeNode` | Memoized, presentational component for a single tree row. |
| `TreeExpandControls` | Expand all, collapse all, and compact view toggle. |
| `SearchBar` | Search input and match counter. |
| `NodeDetails` | Details pane for the selected node (re-resolved by OID after each rebuild): OID, notation, source file, syntax, enumerated values, notification varbinds, description (read from IndexedDB on selection), and children. |
| `OidBreadcrumb` | Clickable `iso → org → dod → …` path above the details pane. |
| `ConflictNotificationPanel` | One-line conflict summary (counts of same-module and shared-OID pairs) that expands into a scrollable list with a file-name filter and **Same module** / **Shared OID** tabs; same-module pairs sort first. Each pair opens a field-by-field diff dialog. |
| `NotificationPanel` | Persistent warnings and errors (missing dependencies, unplaced definitions, failed uploads). Exports `useNotifications`. |
| `StorageManager` | Usage display for this app's IndexedDB data, **Rebuild Tree**, and **Clear All** actions. |
| `MibContentModal` | Raw text viewer for a stored MIB file (text loaded from IndexedDB when opened). |
| `LicensesModal` | Displays bundled third-party open-source license notices fetched from `third-party-licenses.json`. |
| `TextInputModal` | Modal for pasting raw MIB source instead of uploading a file. |
| `ConfirmModal` | Confirmation dialog for destructive actions. |
| `ResizablePanel` | Two-pane splitter that persists its width in `localStorage`. |

`App.tsx` wires these components together and owns transient view state (selection, search query, expanded OIDs). It holds no persisted MIB data of its own.

---

## Data Flow

### Adding a MIB

```text
FileUploader (folder drop, multi-select)
   │ one call for the whole batch
   ▼
useMibStorage.uploadMibs(files, onProgress)
   ├─ getMibsByFileNames(names)         one readonly tx; reuse ids of replaced files
   ├─ read files 16 at a time (FILE_READ_CONCURRENCY)
   │    └─ validateMibContent(text)     reject non-MIB files and read the module
   │                                    name, without a full parse
   ├─ saveMibs(chunk) every 64 files    metadata → `mibs`, text → `mibContents`
   │                                    (UPLOAD_SAVE_CHUNK_SIZE bounds memory)
   ├─ invalidateCachedMibs(savedIds)    make the worker re-read these files
   └─ rebuildAllTrees()                 once, after the last chunk
```

The tree is built **once per batch**, not once per file, and each uploaded file is fully parsed only once—by the rebuild worker. Single-file uploads and pasted text go through `uploadMib` / `uploadMibFromText`, which follow the same steps for one file (`FileUploader` only falls back to calling `uploadMib` per file with `skipReload` when no batch handler is provided).

### Rebuilding the Merged Tree

`rebuildAllTrees()` is the central mutation path, triggered by upload, delete, and the manual **Rebuild Tree** button.

```text
Main Thread                          Rebuild Worker
───────────                          ──────────────
getAllMibMetadata()
getMibContents(ids the worker
               has not cached)
   │ post { mibs } (content only
   │ for those files)
   └──────────────────────────────▶  parse each file (reuse cached parses)
                                        ▼
                                     MibTreeBuilder.buildTree()
                                        ├─ "Missing MIB dependencies: X"
                                        │    → drop modules importing X,
                                        │      record error, retry (up to 10×)
                                        ├─ unplaced definitions (unknown anchor)
                                        │    → record error against source file
                                        ▼
                                     per-file bookkeeping
                                     (node counts, conflicts, errors)
                                        ▼
                                     packTree()
   ┌──────────────────────────────◀  post { packedTree, tcs, files }
   ▼                                 (TypedArray buffers transferred)
unpackTree(lazyDescriptions)            ▼
descriptions held in                 savePackedMergedTree()
  description-store until persisted     (tree record + description chunks)
apply bookkeeping to records            ▼
publish to React state  ← UI ready   post { persisted }
   ▼                                    │
drop in-memory descriptions ◀───────────┘
saveMibMetadata(changed)
   ▼
worker idle for 10 s → terminated (parse cache released)
```

Key design points of this pipeline:
- **Render before persist:** The worker posts the built tree back before writing it to IndexedDB, so the UI renders immediately while persistence finishes in the background. For that window the descriptions that came with the tree are kept in `description-store`; once the worker reports `persisted`, they are dropped and later reads go to IndexedDB.
- **Minimal cross-thread payload:** Only file contents that the worker does not already hold in its parse cache are read from `mibContents` and sent over `postMessage`. The tree comes back packed, so the bulk of it moves as transferred buffers rather than a structured clone of tens of thousands of objects.
- **Short-lived parse cache:** The worker (and its parse cache, which holds a parse of every file) is terminated after `WORKER_IDLE_MS` (10 s) without a request. A rebuild after that starts a new worker, reads every file's content again, and re-parses everything off the main thread. The inline fallback clears its parse cache after every rebuild.
- **No redundant read-back:** `loadData()` (metadata + tree read) only runs on startup, after a failed rebuild, or after operations that don't rebuild (clear, deleting the last file).

### Rendering Pipeline

```text
mergedTree
   │
   ▼ filterTreeToNotifications (when "Traps only" is on)
typeFilteredTree
   │
   ▼ filterTreeByQuery (using deferred search query and the
   │   description matches from findDescriptionMatches)
filteredTree
   │
   ▼ flattenVisibleRows (using expandedOids & compactMode)
TreeRow[]
   │
   ▼ slice to viewport (+ overscan)
<TreeNode> rows
```

---

## State Ownership

| State | Owner | Persistence |
|---|---|---|
| Stored MIB metadata | `useMibStorage` | IndexedDB store `mibs` |
| Raw MIB text | Not held in React state; read on demand | IndexedDB store `mibContents` |
| Merged tree (without descriptions) & TCs | `useMibStorage` | IndexedDB store `mergedTree` (packed tree record) |
| Node descriptions | `description-store` (only until a new tree is persisted) | IndexedDB store `mergedTree` (description chunk records) |
| Storage usage figures | `useMibStorage` | Derived (not persisted) |
| Selected node | `App` | — |
| Search query | `App` | — |
| Expanded OIDs | `App` (`Set<string>`) | — |
| Compact view | `App` | `localStorage`: `mib-browser-compact-mode` |
| Traps-only filter | `App` | `localStorage`: `mib-browser-notifications-only` |
| Panel widths | `ResizablePanel` | `localStorage`: `mib-browser-sidebar-width`, `mib-browser-panel-width` |
| Notifications | `useNotifications` in `App` | — |

Because expansion state is keyed by **OID string** rather than node object reference, it survives tree rebuilds—reloading a file keeps the tree open right where the user left it.

---

## Rendering the Tree

A merged tree of a few hundred vendor MIBs easily reaches tens of thousands of nodes, so the tree view never mounts all of them in the DOM.

### Virtualization (Flatten, Then Window)
`flattenVisibleRows()` walks only expanded branches to produce a flat `TreeRow[]`. `MibTreeView` renders a spacer sized to `rows.length * ROW_HEIGHT` and absolutely positions only the rows inside the viewport (plus `OVERSCAN` above and below). Expanding the entire tree therefore costs a constant number of DOM nodes.

> [!IMPORTANT]
> Every row has a fixed height of **28 px** (`ROW_HEIGHT` in `TreeNode.tsx`, Tailwind class `h-7`). If you change the row height class, update `ROW_HEIGHT` to match—windowing calculations rely on uniform row height.

### Compact View
Folds chains of single-child nodes into one row (`iso / org / dod / internet`). Interactions target the *last* node of the chain (its OID is added to `expandedOids` and selected on click), while `chainOids` tracks all intermediate OIDs so selection highlighting still works when navigating via the breadcrumb.

### Expansion
Held as a `Set<string>` of OIDs in `App`.
- **Collapsing** removes the target OID and all descendant OIDs in one pass using string prefix matching—no subtree traversal needed.
- **Selecting a node** expands the path to it, but preserves the `Set`'s object identity if the path is already open so the row model isn't needlessly rebuilt.

### Search
`filterTreeByQuery` filters the tree rather than merely highlighting, keeping nodes matching on name, OID, or description along with their ancestors. It runs on a `useDeferredValue` copy of the query so typing remains responsive while large trees re-filter at lower priority.

Descriptions are not in memory, so `App` first asks `findDescriptionMatches` for the set of description indexes matching the query (it scans the stored chunks one at a time) and passes that set to `filterTreeByQuery`. Name and OID matches show immediately; description matches join when the scan finishes.

### Traps Only
`filterTreeToNotifications` keeps notification nodes (SMIv2 `NOTIFICATION-TYPE` and SMIv1 `TRAP-TYPE`) and their ancestors. It runs *before* search so searching while enabled searches within traps. Because only branches leading to traps remain, `App` expands them automatically.

---

## Persistence

### IndexedDB

Database: `mib-browser-db` (version 3). The connection is opened once and cached in `indexeddb.ts`, and automatically reopened if the browser closes it or another tab triggers a version change.

| Store | Key | Contents |
|---|---|---|
| `mibs` | `id` | One `StoredMibMetadata` record per file: size, timestamps, module name, node count, conflicts, and dependency errors—**no raw text**. Indexes: `fileName`, `uploadedAt`. |
| `mibContents` | `id` | One `{ id, content }` record per file holding the raw MIB text, under the same id as its `mibs` record. Written and deleted in the same transaction as the metadata. |
| `mergedTree` | `id` / array key | The tree record `{ id: 'merged-tree', packedTree, textualConventions, byteSize }` (a `PackedMibTree` without descriptions), plus description chunk records `{ id: ['merged-tree-descriptions', n], descriptions }` of 1024 descriptions each. |

Additional details:
- **Why split metadata from raw text?** Startup and every rebuild read the metadata of all files; keeping text in `mibContents` means megabytes of source never enter main-thread memory unless a file is viewed, downloaded, or sent to the worker.
- **Why keep descriptions apart from the tree?** They are about half of a tree's memory and only one is on screen at a time. Loading the tree record does not load them; `description-store` reads a chunk when the details pane or a search needs it. The tree record and its chunks are written in one transaction, so a reader never sees one tree with another tree's descriptions.
- **Why store `textualConventions` with the tree?** The rebuild already parses every module. Storing collected TCs alongside the tree lets `NodeDetails` resolve `SYNTAX` enumerations via a fast lookup (checking inline `SYNTAX INTEGER { ... }` first, then the TC index) instead of re-parsing MIB files. Older trees without this field fall back to on-demand parsing.
- **Why store raw MIB text?** Rebuilds need the original source to re-parse (the worker's parse cache does not outlive its 10 s idle timeout, let alone a reload), and `MibContentModal` displays it.
- **Thread ownership:** The rebuild worker writes `mergedTree`; the main thread writes `mibs` and `mibContents`. The main thread writes `mergedTree` only in the inline fallback and when converting an older tree record on load.
- **Older formats:** Upgrading from version 1/2 moves inline `content` out of `mibs` into `mibContents`. Nested (pre-packed) tree records are still read as they are. A packed tree record that still carries its descriptions is rewritten into the chunked layout on first load.
- **Storage usage readout:** Sums the estimated size of this app's own records (`mibs`, `mibContents` via each file's `size`, and the tree's stored `byteSize`) rather than `navigator.storage.estimate().usage`, which counts everything on the origin. `estimate().quota` is still used as the denominator (default 50 MB if unavailable).
- **Transaction safety:** Write promises resolve on transaction completion rather than request success, preventing false positives when a commit fails (e.g., quota exceeded).

### `localStorage`

Stores only lightweight UI preferences (compact view, traps-only filter, panel widths). On startup, `migrateFromLocalStorage()` migrates any legacy MIB data stored under `mib-browser-mibs` into IndexedDB and removes the old key.

### Escape Hatch (`?reset=true`)

Loading the app with **`?reset=true`** terminates the rebuild worker and clears all IndexedDB stores before the initial data load—useful if corrupted data prevents startup. The parameter is immediately stripped from the URL and is the only query parameter the app reads.

---

## Error & Conflict Surfaces

| Situation | Detected In | User Surface |
|---|---|---|
| **Not a MIB file** (missing `DEFINITIONS ::= BEGIN`, `END`, or object definitions) | `validateMibContent` on upload | Toast and notification panel entry. During folder import, counted as *skipped* instead of an error (since folders often include READMEs or archives). |
| **Missing dependency** (an anchor is imported from a module that is not loaded at all) | `MibTreeBuilder` throws; `runRebuild` excludes dependents and retries | Warning in notification panel and error badge on the file row. File stays stored with `nodeCount: 0` and resolves automatically once the missing MIB is uploaded. |
| **Unplaced definitions** (the anchor's module is loaded but does not define it, or the anchor is defined nowhere) | `getUnresolvedOrphans` after the build; `runRebuild` attributes them to files | Warning in notification panel. The rest of the file's definitions stay in the tree. |
| **Conflicting definitions** (two files define the same module differently, or two modules put different names on one OID) | `runRebuild` field-by-field comparison | One-line conflict banner that expands into a filterable list, with a per-object diff dialog and delete action. |

A missing dependency never blocks the rest of the tree: affected modules are excluded and the build retries without them.
