import type { StoredMibData, StoredMibMeta, MibNode, TextualConvention } from '../types/mib';
import { MERGED_TREE_RECORD_KEY, packTree, unpackTree, splitDescriptions } from './tree-codec';
import type { PackedMibTree } from './tree-codec';
import { estimateValueByteSize } from './storage';

const DB_NAME = 'mib-browser-db';
const DB_VERSION = 2;
const STORE_NAME = 'mibs';
const TREE_STORE_NAME = 'mergedTree';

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
      const db = (event.target as IDBOpenDBRequest).result;

      // Create MIBs store if it doesn't exist
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const objectStore = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        objectStore.createIndex('fileName', 'fileName', { unique: false });
        objectStore.createIndex('uploadedAt', 'uploadedAt', { unique: false });
      }

      // Create merged tree store (single entry)
      if (!db.objectStoreNames.contains(TREE_STORE_NAME)) {
        db.createObjectStore(TREE_STORE_NAME, { keyPath: 'id' });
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

// Get all MIBs
export async function getAllMibs(): Promise<StoredMibData[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Strip a record down to what the UI keeps in memory */
export function toMibMeta(mib: StoredMibData): StoredMibMeta {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { content: _content, ...meta } = mib;
  return meta;
}

// Get every MIB without its content.
// Walks a cursor rather than calling getAll(), so only one file's content is
// alive at a time instead of every file's at once.
export async function getAllMibMetas(): Promise<StoredMibMeta[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const metas: StoredMibMeta[] = [];
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).openCursor();

    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(metas);
        return;
      }
      metas.push(toMibMeta(cursor.value as StoredMibData));
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

// Read full records (content included) for the given ids, in one transaction
export async function getMibsByIds(ids: string[]): Promise<StoredMibData[]> {
  if (ids.length === 0) return [];
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const found: Array<StoredMibData | undefined> = new Array(ids.length);
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve(found.filter((m): m is StoredMibData => !!m));
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    ids.forEach((id, i) => {
      const request = store.get(id);
      request.onsuccess = () => {
        found[i] = request.result;
      };
    });
  });
}

// Get a single MIB by file name (uses the fileName index)
// Avoids loading every stored MIB just to look one up.
export async function getMibByFileName(fileName: string): Promise<StoredMibData | null> {
  const db = await openDB();
  const transaction = db.transaction(STORE_NAME, 'readonly');
  const index = transaction.objectStore(STORE_NAME).index('fileName');
  const result = await requestToPromise(index.get(fileName));
  return result || null;
}

// Look up multiple MIBs by file name in a single readonly transaction.
// Much cheaper than awaiting getMibByFileName() per file during bulk uploads.
export async function getMibsByFileNames(fileNames: string[]): Promise<Map<string, StoredMibData>> {
  const results = new Map<string, StoredMibData>();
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
          results.set(fileName, request.result);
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

// Save or update a MIB.
// Settles on the transaction, not on the request: a write only counts once the
// transaction commits, and a commit can still fail (a full quota is the usual
// way). Resolving on the request means reporting a successful upload for data
// that never reached the disk.
export async function saveMib(mib: StoredMibData): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.put(mib);
  });
}

// Save or update multiple MIBs in a single transaction
// Much cheaper than awaiting saveMib() per file, which opens one transaction each.
export async function saveMibs(mibs: StoredMibData[]): Promise<void> {
  if (mibs.length === 0) return;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    mibs.forEach(mib => store.put(mib));
  });
}

// Delete a MIB by ID
export async function deleteMib(id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.delete(id);
  });
}

// Delete multiple MIBs by IDs, in a single transaction
export async function deleteMibs(ids: string[]): Promise<void> {
  // No requests would ever fire, so the transaction would never complete
  if (ids.length === 0) return;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    ids.forEach(id => store.delete(id));
  });
}

// Clear all MIBs
export async function clearAllMibs(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.clear();
  });
}

// The merged tree record's byte size, as recorded when it was written.
// Records written before the size was stored are measured instead.
async function getMergedTreeByteSize(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const store = transaction.objectStore(TREE_STORE_NAME);
    const request = store.get(MERGED_TREE_RECORD_KEY);

    request.onsuccess = () => {
      const result = request.result as StoredMergedTreeRecord | undefined;
      resolve(result ? result.byteSize ?? estimateValueByteSize(result) : 0);
    };
    request.onerror = () => reject(request.error);
  });
}

// Get storage size used by this app's IndexedDB database (`mib-browser-db`)
//
// Measures only the records persisted by this app (`mibs` and `mergedTree`)
// instead of `navigator.storage.estimate().usage`, which aggregates every app
// and storage backend (Cache API, Service Workers, other IndexedDB databases)
// sharing the same origin (e.g. GitHub Pages or localhost).
//
// Pass already-loaded MIBs and the merged tree's byte size to avoid
// re-reading IndexedDB records.
export async function getStorageInfo(
  knownMibs?: StoredMibMeta[],
  knownTreeByteSize?: number
): Promise<{ used: number; available: number; percentage: number }> {
  const mibs = knownMibs ?? (await getAllMibMetas());
  let mibsBytes = estimateValueByteSize(mibs);
  for (const mib of mibs) {
    // A record held without its content still stores it: count the content
    // by its UTF-8 size, which is what `size` records
    if (!('content' in mib)) mibsBytes += 'content'.length + mib.size;
  }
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

// Description chunks live in the merged tree store next to the tree record,
// under array keys: [DESCRIPTION_KEY_PREFIX, chunkIndex]. Array keys sort after
// every string key, so the whole set is one key range.
const DESCRIPTION_KEY_PREFIX = 'merged-tree-descriptions';
const DESCRIPTION_KEY_RANGE = (): IDBKeyRange =>
  IDBKeyRange.bound([DESCRIPTION_KEY_PREFIX, 0], [DESCRIPTION_KEY_PREFIX, Infinity]);

interface StoredDescriptionChunk {
  id: [string, number];
  descriptions: string[];
}

interface StoredMergedTreeRecord {
  id: string;
  packedTree?: PackedMibTree;
  tree?: MibNode[];
  textualConventions?: TextualConvention[];
  /** Byte size of this record and its description chunks together */
  byteSize?: number;
}

// Write a packed tree: the tree record, and its descriptions as separate
// chunks, replacing whatever tree was stored before. One transaction, so a
// reader never sees a tree with another tree's descriptions.
async function writePackedTree(
  packedTree: PackedMibTree,
  textualConventions: TextualConvention[],
  knownByteSize?: number
): Promise<number> {
  const { packed, chunks } = splitDescriptions(packedTree);
  const record: StoredMergedTreeRecord = {
    id: MERGED_TREE_RECORD_KEY,
    packedTree: packed,
    textualConventions,
  };
  const byteSize =
    knownByteSize ??
    estimateValueByteSize(record) + chunks.reduce((sum, chunk) => sum + estimateValueByteSize(chunk), 0);
  record.byteSize = byteSize;

  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(TREE_STORE_NAME);

    // The merged tree is the largest thing written here, so it is the write
    // most likely to fail at commit time. Settle on the transaction.
    transaction.oncomplete = () => resolve(byteSize);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);

    store.delete(DESCRIPTION_KEY_RANGE());
    store.put(record);
    chunks.forEach((descriptions, i) => {
      const chunk: StoredDescriptionChunk = { id: [DESCRIPTION_KEY_PREFIX, i], descriptions };
      store.put(chunk);
    });
  });
}

// Save merged tree (single instance)
// The TEXTUAL-CONVENTIONs are stored alongside the tree because the rebuild has
// already parsed every module and therefore has them in hand. Without this the
// node details panel would have to re-parse every stored MIB to resolve a
// node's SYNTAX.
export async function saveMergedTree(
  tree: MibNode[],
  textualConventions: TextualConvention[] = []
): Promise<number> {
  return writePackedTree(packTree(tree), textualConventions);
}

// Load merged tree.
// `textualConventions` is undefined for trees stored before they were persisted,
// which the caller treats as "not available" rather than "none".
//
// Descriptions are not loaded: the nodes come back with `descriptionIndex`
// set, to be read through lib/description-store. A tree stored before
// descriptions were kept apart is converted to that layout here, once.
// Legacy nested records are returned as they are, descriptions included.
export async function loadMergedTree(): Promise<{
  tree: MibNode[];
  textualConventions?: TextualConvention[];
  byteSize: number;
}> {
  const db = await openDB();
  const result = await new Promise<StoredMergedTreeRecord | undefined>((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const request = transaction.objectStore(TREE_STORE_NAME).get(MERGED_TREE_RECORD_KEY);
    request.onsuccess = () => resolve(request.result as StoredMergedTreeRecord | undefined);
    request.onerror = () => reject(request.error);
  });

  if (!result) return { tree: [], byteSize: 0 };

  const byteSize = result.byteSize ?? estimateValueByteSize(result);

  if (!result.packedTree) {
    return { tree: result.tree || [], textualConventions: result.textualConventions, byteSize };
  }

  if (result.packedTree.version === 1 && result.packedTree.descriptions) {
    // Move the descriptions out of the tree record. Awaited, so that a
    // description read right after this sees the chunks.
    await writePackedTree(result.packedTree, result.textualConventions ?? [], byteSize);
  }

  return {
    tree: unpackTree(result.packedTree, { lazyDescriptions: true }),
    textualConventions: result.textualConventions,
    byteSize,
  };
}

// Read one chunk of the stored tree's descriptions
export async function loadDescriptionChunk(chunkIndex: number): Promise<string[] | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const request = transaction
      .objectStore(TREE_STORE_NAME)
      .get([DESCRIPTION_KEY_PREFIX, chunkIndex]);
    request.onsuccess = () => {
      const chunk = request.result as StoredDescriptionChunk | undefined;
      resolve(chunk?.descriptions);
    };
    request.onerror = () => reject(request.error);
  });
}

// Visit every chunk of the stored tree's descriptions in order, one at a time,
// so that no more than one chunk is alive at once
export async function forEachDescriptionChunk(
  visit: (chunkIndex: number, descriptions: string[]) => void
): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(TREE_STORE_NAME, 'readonly');
    const request = transaction.objectStore(TREE_STORE_NAME).openCursor(DESCRIPTION_KEY_RANGE());
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      const chunk = cursor.value as StoredDescriptionChunk;
      visit(chunk.id[1], chunk.descriptions);
      cursor.continue();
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
    store.delete(DESCRIPTION_KEY_RANGE());
  });
}
