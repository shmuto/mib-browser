import type { StoredMibData, StoredMibMetadata, MibNode, TextualConvention } from '../types/mib';
import { MERGED_TREE_RECORD_KEY, packTree, unpackTree } from './tree-codec';
import type { PackedMibTree } from './tree-codec';
import { estimateValueByteSize } from './storage';

const DB_NAME = 'mib-browser-db';
const DB_VERSION = 3;
const STORE_NAME = 'mibs';
const CONTENT_STORE_NAME = 'mibContents';
const TREE_STORE_NAME = 'mergedTree';

interface StoredMibContentRecord {
  id: string;
  content: string;
}

type StoredMibRawRecord = StoredMibMetadata & { content?: string };

function toMetadata(record: StoredMibRawRecord): StoredMibMetadata {
  if (!('content' in record)) return record;
  const { content: _content, ...metadata } = record;
  return metadata;
}

// Cached connection.
// Opening a new connection for every operation is expensive: a tree rebuild
// performs one write per MIB file, which used to mean one `indexedDB.open()`
// per file. The connection is reused and only dropped when it actually closes.
let dbPromise: Promise<IDBDatabase> | null = null;

// Open IndexedDB database (connection is cached and reused)
function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;

      // Drop the cached connection if it goes away (tab closed the DB, or
      // another tab requested a version change) so the next call reopens it.
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };

      resolve(db);
    };

    request.onupgradeneeded = (event) => {
      const req = event.target as IDBOpenDBRequest;
      const db = req.result;
      const transaction = req.transaction!;

      // Create MIBs metadata store if it doesn't exist
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const objectStore = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        objectStore.createIndex('fileName', 'fileName', { unique: false });
        objectStore.createIndex('uploadedAt', 'uploadedAt', { unique: false });
      }

      // Create merged tree store (single entry)
      if (!db.objectStoreNames.contains(TREE_STORE_NAME)) {
        db.createObjectStore(TREE_STORE_NAME, { keyPath: 'id' });
      }

      // Create dedicated store for raw MIB file text so reading metadata does
      // not load megabytes of source text into main-thread memory.
      if (!db.objectStoreNames.contains(CONTENT_STORE_NAME)) {
        const contentStore = db.createObjectStore(CONTENT_STORE_NAME, { keyPath: 'id' });

        // Migrate existing v1/v2 records that stored `content` inline in `mibs`
        if (event.oldVersion > 0 && event.oldVersion < 3) {
          const mibStore = transaction.objectStore(STORE_NAME);
          const cursorReq = mibStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const record = cursor.value as StoredMibRawRecord;
            if (typeof record.content === 'string') {
              contentStore.put({ id: record.id, content: record.content } satisfies StoredMibContentRecord);
              cursor.update(toMetadata(record));
            }
            cursor.continue();
          };
        }
      }
    };
  }).catch(error => {
    dbPromise = null;
    throw error;
  });

  return dbPromise;
}

// Wrap an IDBRequest in a promise
function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Get metadata for all stored MIBs without loading raw file text into memory
export async function getAllMibMetadata(): Promise<StoredMibMetadata[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();

    request.onsuccess = () => {
      const records = request.result as StoredMibRawRecord[];
      resolve(records.map(toMetadata));
    };
    request.onerror = () => reject(request.error);
  });
}

// Load raw text for a single MIB on demand (e.g. for the source viewer modal or download)
export async function getMibContent(id: string): Promise<string | null> {
  const db = await openDB();
  const transaction = db.transaction(CONTENT_STORE_NAME, 'readonly');
  const record = await requestToPromise<StoredMibContentRecord | undefined>(
    transaction.objectStore(CONTENT_STORE_NAME).get(id)
  );
  return record ? record.content : null;
}

// Batch-load raw text for a subset of MIBs in one readonly transaction
// (used to fetch only files the rebuild worker does not already cache).
export async function getMibContents(ids: string[]): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  if (ids.length === 0) return results;

  const uniqueIds = Array.from(new Set(ids));
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(CONTENT_STORE_NAME, 'readonly');
    const store = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve(results);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    for (const id of uniqueIds) {
      const request = store.get(id);
      request.onsuccess = () => {
        const record = request.result as StoredMibContentRecord | undefined;
        if (record && typeof record.content === 'string') {
          results.set(id, record.content);
        }
      };
    }
  });
}

// Get all MIBs including raw content (joins metadata and content stores)
export async function getAllMibs(): Promise<StoredMibData[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readonly');
    const metaReq = transaction.objectStore(STORE_NAME).getAll();
    const contentReq = transaction.objectStore(CONTENT_STORE_NAME).getAll();

    let metas: StoredMibRawRecord[] = [];
    let contents: StoredMibContentRecord[] = [];

    metaReq.onsuccess = () => {
      metas = metaReq.result as StoredMibRawRecord[];
    };
    contentReq.onsuccess = () => {
      contents = contentReq.result as StoredMibContentRecord[];
    };

    transaction.oncomplete = () => {
      const contentById = new Map<string, string>();
      for (const entry of contents) {
        contentById.set(entry.id, entry.content);
      }
      resolve(
        metas.map(record => ({
          ...toMetadata(record),
          content: contentById.get(record.id) ?? record.content ?? '',
        }))
      );
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

// Get a single MIB's metadata by file name (uses the fileName index)
// Avoids loading every stored MIB or its raw content just to look one up.
export async function getMibByFileName(fileName: string): Promise<StoredMibMetadata | null> {
  const db = await openDB();
  const transaction = db.transaction(STORE_NAME, 'readonly');
  const index = transaction.objectStore(STORE_NAME).index('fileName');
  const result = await requestToPromise<StoredMibRawRecord | undefined>(index.get(fileName));
  return result ? toMetadata(result) : null;
}

// Look up multiple MIBs by file name in a single readonly transaction.
// Much cheaper than awaiting getMibByFileName() per file during bulk uploads.
export async function getMibsByFileNames(fileNames: string[]): Promise<Map<string, StoredMibMetadata>> {
  const results = new Map<string, StoredMibMetadata>();
  if (fileNames.length === 0) return results;

  const uniqueNames = Array.from(new Set(fileNames));
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const index = transaction.objectStore(STORE_NAME).index('fileName');

    transaction.oncomplete = () => resolve(results);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    for (const fileName of uniqueNames) {
      const request = index.get(fileName);
      request.onsuccess = () => {
        if (request.result) {
          results.set(fileName, toMetadata(request.result as StoredMibRawRecord));
        }
      };
    }
  });
}

// Count stored MIBs without reading their contents
export async function countMibs(): Promise<number> {
  const db = await openDB();
  const transaction = db.transaction(STORE_NAME, 'readonly');
  return requestToPromise(transaction.objectStore(STORE_NAME).count());
}

// Save or update a MIB (metadata + raw text in one atomic transaction).
// Settles on the transaction, not on the request: a write only counts once the
// transaction commits, and a commit can still fail (a full quota is the usual
// way). Resolving on the request means reporting a successful upload for data
// that never reached the disk.
export async function saveMib(mib: StoredMibData): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readwrite');
    const metaStore = transaction.objectStore(STORE_NAME);
    const contentStore = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    const { content, ...metadata } = mib;
    metaStore.put(metadata);
    contentStore.put({ id: mib.id, content } satisfies StoredMibContentRecord);
  });
}

// Save or update multiple MIBs (metadata + raw text) in a single transaction.
// Much cheaper than awaiting saveMib() per file, which opens one transaction each.
export async function saveMibs(mibs: StoredMibData[]): Promise<void> {
  if (mibs.length === 0) return;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readwrite');
    const metaStore = transaction.objectStore(STORE_NAME);
    const contentStore = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    for (const mib of mibs) {
      const { content, ...metadata } = mib;
      metaStore.put(metadata);
      contentStore.put({ id: mib.id, content } satisfies StoredMibContentRecord);
    }
  });
}

// Update only metadata records (e.g. post-rebuild node counts, conflicts, errors)
// without rewriting raw MIB text in `mibContents`.
export async function saveMibMetadata(mibs: StoredMibMetadata[]): Promise<void> {
  if (mibs.length === 0) return;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    for (const mib of mibs) {
      store.put(toMetadata(mib));
    }
  });
}

// Delete a MIB by ID (removes both metadata and raw content)
export async function deleteMib(id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readwrite');
    const metaStore = transaction.objectStore(STORE_NAME);
    const contentStore = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    metaStore.delete(id);
    contentStore.delete(id);
  });
}

// Delete multiple MIBs by IDs, in a single transaction
export async function deleteMibs(ids: string[]): Promise<void> {
  // No requests would ever fire, so the transaction would never complete
  if (ids.length === 0) return;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readwrite');
    const metaStore = transaction.objectStore(STORE_NAME);
    const contentStore = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    for (const id of ids) {
      metaStore.delete(id);
      contentStore.delete(id);
    }
  });
}

// Clear all MIBs and their raw contents
export async function clearAllMibs(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME, CONTENT_STORE_NAME], 'readwrite');
    const metaStore = transaction.objectStore(STORE_NAME);
    const contentStore = transaction.objectStore(CONTENT_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    metaStore.clear();
    contentStore.clear();
  });
}

// Read the raw mergedTree record and estimate its byte size without unpacking it
async function getMergedTreeByteSize(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const store = transaction.objectStore(TREE_STORE_NAME);
    const request = store.get(MERGED_TREE_RECORD_KEY);

    request.onsuccess = () => {
      const result = request.result as StoredMergedTreeRecord | undefined;
      resolve(result ? estimateValueByteSize(result) : 0);
    };
    request.onerror = () => reject(request.error);
  });
}

// Estimate stored bytes across both `mibs` and `mibContents` without loading
// raw MIB text from IndexedDB. When callers pass full `StoredMibData` records
// (carrying `content`), `estimateValueByteSize` already accounts for the text;
// when they pass metadata-only records, `mib.size` supplies the UTF-8 byte
// length of the corresponding `mibContents` entry.
function estimateMibsByteSize(mibs: ReadonlyArray<StoredMibMetadata & { content?: string }>): number {
  let total = estimateValueByteSize(mibs);
  for (const mib of mibs) {
    if (mib.content === undefined) {
      total += mib.size;
    }
  }
  return total;
}

// Get storage size used by this app's IndexedDB database (`mib-browser-db`)
//
// Measures only the records persisted by this app (`mibs`, `mibContents`, and
// `mergedTree`) instead of `navigator.storage.estimate().usage`, which
// aggregates every app and storage backend sharing the same origin (e.g.
// GitHub Pages or localhost).
//
// Pass already-loaded MIB metadata and the merged tree's byte size to avoid
// re-reading IndexedDB records.
export async function getStorageInfo(
  knownMibs?: ReadonlyArray<StoredMibMetadata & { content?: string }>,
  knownTreeByteSize?: number
): Promise<{ used: number; available: number; percentage: number }> {
  const mibs = knownMibs ?? (await getAllMibMetadata());
  const mibsBytes = estimateMibsByteSize(mibs);
  const treeBytes = knownTreeByteSize ?? (await getMergedTreeByteSize());
  const used = mibsBytes + treeBytes;

  let quota = 50 * 1024 * 1024; // Default: 50MB
  if (typeof navigator !== 'undefined' && 'storage' in navigator && 'estimate' in navigator.storage) {
    try {
      const estimate = await navigator.storage.estimate();
      quota = estimate.quota || quota;
    } catch {
      // Keep default quota when storage.estimate() is unavailable
    }
  }

  return {
    used,
    available: Math.max(0, quota - used),
    percentage: quota > 0 ? Math.min(100, (used / quota) * 100) : 0,
  };
}

// Migrate from localStorage to IndexedDB
export async function migrateFromLocalStorage(): Promise<number> {
  const STORAGE_KEY = 'mib-browser-mibs';

  try {
    const data = localStorage.getItem(STORAGE_KEY);
    if (!data) return 0;

    const mibs: StoredMibData[] = JSON.parse(data);

    // Save all MIBs to IndexedDB (single transaction)
    await saveMibs(mibs);

    // Remove from localStorage after successful migration
    localStorage.removeItem(STORAGE_KEY);

    return mibs.length;
  } catch (error) {
    console.error('Migration from localStorage failed:', error);
    return 0;
  }
}

// Save merged tree (single instance)
// Persist an already-packed merged tree without re-running `packTree`.
export async function savePackedMergedTree(
  packedTree: PackedMibTree,
  textualConventions: TextualConvention[] = []
): Promise<number> {
  const record: StoredMergedTreeRecord = {
    id: MERGED_TREE_RECORD_KEY,
    packedTree,
    textualConventions,
  };
  const byteSize = estimateValueByteSize(record);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(TREE_STORE_NAME);

    // The merged tree is the largest thing written here, so it is the write
    // most likely to fail at commit time. Settle on the transaction.
    transaction.oncomplete = () => resolve(byteSize);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.put(record);
  });
}

// The TEXTUAL-CONVENTIONs are stored alongside the tree because the rebuild has
// already parsed every module and therefore has them in hand. Without this the
// node details panel would have to re-parse every stored MIB to resolve a
// node's SYNTAX.
export async function saveMergedTree(
  tree: MibNode[],
  textualConventions: TextualConvention[] = []
): Promise<number> {
  const packedTree = packTree(tree);
  return savePackedMergedTree(packedTree, textualConventions);
}

interface StoredMergedTreeRecord {
  id: string;
  packedTree?: PackedMibTree;
  tree?: MibNode[];
  textualConventions?: TextualConvention[];
}

// Load merged tree.
// `textualConventions` is undefined for trees stored before they were persisted,
// which the caller treats as "not available" rather than "none".
// Supports both the compact packed format and legacy nested records.
export async function loadMergedTree(): Promise<{
  tree: MibNode[];
  textualConventions?: TextualConvention[];
  byteSize: number;
}> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const store = transaction.objectStore(TREE_STORE_NAME);
    const request = store.get(MERGED_TREE_RECORD_KEY);

    request.onsuccess = () => {
      const result = request.result as StoredMergedTreeRecord | undefined;
      const byteSize = result ? estimateValueByteSize(result) : 0;
      const tree = result?.packedTree
        ? unpackTree(result.packedTree)
        : result?.tree || [];
      resolve({
        tree,
        textualConventions: result?.textualConventions,
        byteSize,
      });
    };
    request.onerror = () => reject(request.error);
  });
}

// Clear merged tree
export async function clearMergedTree(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(TREE_STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.delete(MERGED_TREE_RECORD_KEY);
  });
}
