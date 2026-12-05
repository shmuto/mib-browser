/**
 * Custom hook for MIB storage (IndexedDB version)
 */

import { useState, useEffect, useCallback } from 'react';
import type { StoredMibData, StorageInfo, UploadResult, MibNode, MibConflict, TextualConvention } from '../types/mib';
import {
  getAllMibs,
  getMibByFileName,
  getMibsByFileNames,
  countMibs,
  saveMib,
  saveMibs,
  deleteMib,
  deleteMibs,
  getStorageInfo,
  clearAllMibs,
  migrateFromLocalStorage,
  loadMergedTree,
  clearMergedTree,
} from '../lib/indexeddb';
import { generateId } from '../lib/storage';
import { validateMibContent } from '../lib/mib-parser';
import { requestRebuild, invalidateCachedMibs } from '../lib/rebuild-client';
import type { RebuildFileResult, RebuildResult } from '../lib/rebuild';

interface UseMibStorageOptions {
  onNotification?: (type: 'error' | 'warning' | 'success' | 'info', title: string, details?: string[]) => void;
}

function stringArraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function conflictsEqual(a: MibConflict[] | undefined, b: MibConflict[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i];
    const cb = b[i];
    if (
      ca.kind !== cb.kind ||
      ca.oid !== cb.oid ||
      ca.name !== cb.name ||
      ca.existingFile !== cb.existingFile ||
      ca.newFile !== cb.newFile ||
      ca.differences.length !== cb.differences.length
    ) {
      return false;
    }
    for (let j = 0; j < ca.differences.length; j++) {
      const da = ca.differences[j];
      const db = cb.differences[j];
      if (
        da.field !== db.field ||
        da.existingValue !== db.existingValue ||
        da.newValue !== db.newValue
      ) {
        return false;
      }
    }
  }
  return true;
}

function hasFileBookkeepingChanged(mib: StoredMibData, file: RebuildFileResult): boolean {
  return (
    mib.nodeCount !== file.nodeCount ||
    mib.error !== file.error ||
    !stringArraysEqual(mib.missingDependencies, file.missingDependencies) ||
    !conflictsEqual(mib.conflicts, file.conflicts)
  );
}

const FILE_READ_CONCURRENCY = 16;

export function useMibStorage(options: UseMibStorageOptions = {}) {
  const { onNotification } = options;
  const [mibs, setMibs] = useState<StoredMibData[]>([]);
  const [mergedTree, setMergedTree] = useState<MibNode[]>([]);
  // undefined = not stored with this tree (built before they were persisted)
  const [textualConventions, setTextualConventions] = useState<TextualConvention[] | undefined>(undefined);
  const [storageInfo, setStorageInfo] = useState<StorageInfo>({
    used: 0,
    available: 0,
    percentage: 0,
  });
  const [loading, setLoading] = useState(true);

  // Initial load
  useEffect(() => {
    // Clear data if ?reset=true URL parameter exists
    // Security: Only process whitelisted parameters (currently only 'reset')
    const urlParams = new URLSearchParams(window.location.search);
    const resetParam = urlParams.get('reset');
    if (resetParam === 'true') {
      // Remove reset parameter from URL
      urlParams.delete('reset');
      const newUrl = urlParams.toString()
        ? `${window.location.pathname}?${urlParams.toString()}`
        : window.location.pathname;
      window.history.replaceState({}, '', newUrl);

      // Clear data then load
      clearAllMibs().then(() => clearMergedTree()).then(() => loadData());
    } else {
      loadData();
    }
  }, []);

  // Push freshly built data into React state.
  // Called before the merged tree is persisted so the UI does not wait on the
  // slowest step of a rebuild.
  const publishState = useCallback((
    nextMibs: StoredMibData[],
    nextTree: MibNode[],
    nextTcs: TextualConvention[] | undefined,
    nextTreeByteSize?: number
  ) => {
    setMibs([...nextMibs]);
    setMergedTree(nextTree);
    setTextualConventions(nextTcs);
    if (nextTreeByteSize !== undefined) {
      getStorageInfo(nextMibs, nextTreeByteSize)
        .then(setStorageInfo)
        .catch(() => { /* usage figures are cosmetic */ });
    }
  }, []);

  // Load data
  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      // Attempt migration from LocalStorage
      await migrateFromLocalStorage();

      // Load MIBs from IndexedDB
      const loadedMibs = await getAllMibs();
      setMibs(loadedMibs);

      // Load merged tree
      const { tree, textualConventions: storedTcs, byteSize: treeByteSize } = await loadMergedTree();
      setMergedTree(tree);
      setTextualConventions(storedTcs);

      // Get storage info (reuse the MIBs and merged tree size already read above)
      const info = await getStorageInfo(loadedMibs, treeByteSize);
      setStorageInfo(info);
    } catch (error) {
      console.error('Failed to load data:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  // Rebuild the merged tree from every stored MIB.
  // The parse, the tree build and the tree write all happen in a Web Worker, so
  // the main thread only reads the records, applies the per-file bookkeeping the
  // worker sends back, and renders.
  const rebuildAllTrees = useCallback(async (): Promise<void> => {
    const allMibs = await getAllMibs();
    const mibsById = new Map(allMibs.map(mib => [mib.id, mib]));
    const changedIds = new Set<string>();
    let storageUpdated = false;

    // Apply what the rebuild worked out to the records, and show the result
    const applyResult = (result: RebuildResult) => {
      for (const file of result.files) {
        const mib = mibsById.get(file.id);
        if (!mib) continue;
        if (hasFileBookkeepingChanged(mib, file)) {
          changedIds.add(file.id);
          mib.nodeCount = file.nodeCount;
          mib.conflicts = file.conflicts;
          mib.error = file.error;
          mib.missingDependencies = file.missingDependencies;
        }
      }

      if (result.treeByteSize !== undefined) {
        storageUpdated = true;
      }
      publishState(allMibs, result.tree, result.textualConventions, result.treeByteSize);
    };

    const result = await requestRebuild(allMibs, applyResult);

    if (!storageUpdated) {
      getStorageInfo(allMibs, result.treeByteSize)
        .then(setStorageInfo)
        .catch(() => { /* usage figures are cosmetic */ });
    }

    // Persist only records whose bookkeeping actually changed (the worker has
    // already written the tree). Avoids rewriting megabytes of unchanged MIB
    // content on the main thread after adding or removing a single file.
    if (changedIds.size > 0) {
      const changed: StoredMibData[] = [];
      for (const id of changedIds) {
        const mib = mibsById.get(id);
        if (mib) changed.push(mib);
      }
      await saveMibs(changed);
    }

    // Notify about files whose definitions could not all be placed. They are
    // in the tree, just not whole, so this is separate from the exclusions below.
    if (result.unplacedFiles?.length && onNotification) {
      const unplacedSet = new Set(result.unplacedFiles);
      const details = allMibs
        .filter(mib => unplacedSet.has(mib.fileName))
        .map(mib => `${mib.fileName}: ${mib.error || 'some definitions could not be placed'}`);

      onNotification(
        'warning',
        `${result.unplacedFiles.length} file(s) have definitions that could not be placed`,
        details
      );
    }

    // Notify if there are error files
    if (result.errorFiles.length > 0 && onNotification) {
      const errorSet = new Set(result.errorFiles);
      const errorDetails = allMibs
        .filter(mib => errorSet.has(mib.fileName))
        .map(mib => `${mib.fileName}: ${mib.error || 'Unknown error'}`);

      onNotification('warning', `${result.errorFiles.length} file(s) have missing dependencies`, errorDetails);
    }
  }, [onNotification, publishState]);

  // Upload a single MIB file (using 3-pass approach in the worker)
  const uploadMib = useCallback(async (file: File, _forceUpload = false, skipReload = false): Promise<UploadResult> => {
    try {
      const content = await file.text();

      // Validate and extract module name without running a full parse on the main thread
      const validation = validateMibContent(content);
      if (!validation.isValid) {
        return {
          success: false,
          error: validation.error,
          reason: 'not-a-mib',
        };
      }

      // Look up an existing record for this file (indexed lookup, not a full read)
      const existingMib = await getMibByFileName(file.name);

      // Temporarily save as StoredMibData (nodeCount is 0)
      // Updated later by rebuildAllTrees
      const mibData: StoredMibData = {
        id: existingMib ? existingMib.id : generateId(), // Reuse ID if existing
        fileName: file.name,
        content,
        nodeCount: 0, // Updated by rebuildAllTrees
        uploadedAt: existingMib ? existingMib.uploadedAt : Date.now(), // Keep original upload time if existing
        lastAccessedAt: Date.now(),
        size: file.size,
        mibName: validation.mibName || 'UNKNOWN',
        conflicts: undefined, // Updated by rebuildAllTrees
      };

      await saveMib(mibData);

      // Ensure the worker receives the new/updated content on rebuild
      invalidateCachedMibs([mibData.id]);

      // Rebuild all MIBs (only if skipReload is false)
      if (!skipReload) {
        try {
          // rebuildAllTrees publishes the new tree and MIB list itself
          await rebuildAllTrees();
        } catch (error) {
          // If error in rebuildAllTrees (e.g., missing MIBs)
          // rebuildAllTrees already saved error info to affected files
          await loadData(); // Reload
          throw error; // Rethrow error
        }
      }

      return { success: true };
    } catch (error) {
      console.error('Failed to upload MIB:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }, [loadData, rebuildAllTrees]);

  // Batch-upload multiple MIB files in a single lookup + save transaction, then
  // rebuild once. Avoids N*2 individual IndexedDB transactions, redundant
  // main-thread parsing, and duplicate rebuilds when non-MIB files are skipped.
  const uploadMibs = useCallback(async (
    files: File[],
    onProgress?: (
      processed: number,
      total: number,
      currentFile: string,
      phase?: 'reading' | 'saving' | 'rebuilding'
    ) => void
  ): Promise<Array<{ file: File; result: UploadResult }>> => {
    const results: Array<{ file: File; result: UploadResult }> = [];
    if (files.length === 0) return results;

    // Look up existing records for all file names in one readonly transaction
    let existingByFileName: Map<string, StoredMibData>;
    try {
      existingByFileName = await getMibsByFileNames(files.map(f => f.name));
    } catch (error) {
      console.error('Failed to look up existing MIBs:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      return files.map(file => ({
        file,
        result: { success: false, error: message },
      }));
    }

    const toSaveByFileName = new Map<string, StoredMibData>();
    const savedIds = new Set<string>();
    const now = Date.now();
    let processed = 0;

    for (let offset = 0; offset < files.length; offset += FILE_READ_CONCURRENCY) {
      const batch = files.slice(offset, offset + FILE_READ_CONCURRENCY);
      const texts = await Promise.all(
        batch.map(async file => {
          try {
            return { file, content: await file.text(), readError: null as unknown };
          } catch (readError) {
            return { file, content: '', readError };
          }
        })
      );

      for (const { file, content, readError } of texts) {
        processed++;

        if (readError) {
          results.push({
            file,
            result: {
              success: false,
              error: readError instanceof Error ? readError.message : 'Failed to read file',
            },
          });
          continue;
        }

        const validation = validateMibContent(content);
        if (!validation.isValid) {
          results.push({
            file,
            result: {
              success: false,
              error: validation.error,
              reason: 'not-a-mib',
            },
          });
          continue;
        }

        const existing = toSaveByFileName.get(file.name) ?? existingByFileName.get(file.name);
        const mibData: StoredMibData = {
          id: existing ? existing.id : generateId(),
          fileName: file.name,
          content,
          nodeCount: 0,
          uploadedAt: existing ? existing.uploadedAt : now,
          lastAccessedAt: now,
          size: file.size,
          mibName: validation.mibName || 'UNKNOWN',
          conflicts: undefined,
        };

        toSaveByFileName.set(file.name, mibData);
        savedIds.add(mibData.id);
        results.push({ file, result: { success: true } });
      }

      onProgress?.(processed, files.length, batch[batch.length - 1].name, 'reading');
    }

    const markQueuedAsFailed = (message: string) => {
      for (const entry of results) {
        if (entry.result.success) {
          entry.result = { success: false, error: message };
        }
      }
    };

    if (toSaveByFileName.size > 0) {
      onProgress?.(files.length, files.length, '', 'saving');
      try {
        await saveMibs(Array.from(toSaveByFileName.values()));
      } catch (error) {
        console.error('Failed to save uploaded MIBs:', error);
        const message = error instanceof Error ? error.message : 'Failed to save MIBs to storage';
        markQueuedAsFailed(message);
        return results;
      }

      invalidateCachedMibs(savedIds);

      onProgress?.(files.length, files.length, '', 'rebuilding');
      try {
        await rebuildAllTrees();
      } catch (error) {
        console.error('Failed to rebuild after batch upload:', error);
        const message = error instanceof Error ? error.message : 'Failed to rebuild MIB tree';
        try {
          await loadData();
        } catch (reloadError) {
          console.error('Failed to reload data after rebuild failure:', reloadError);
        }
        markQueuedAsFailed(`Failed to rebuild tree: ${message}`);
      }
    }

    return results;
  }, [loadData, rebuildAllTrees]);

  // Delete a single MIB
  const removeMib = useCallback(async (id: string): Promise<void> => {
    try {
      await deleteMib(id);
      // Rebuild tree with remaining MIBs
      const remainingCount = await countMibs();
      if (remainingCount > 0) {
        try {
          // rebuildAllTrees publishes the new tree and MIB list itself
          await rebuildAllTrees();
        } catch {
          // Tree build failed (e.g., missing MIBs) - fall back to a full reload
          await loadData();
        }
      } else {
        // Clear tree if no MIBs remain
        await clearMergedTree();
        await loadData();
      }
    } catch (error) {
      console.error('Failed to delete MIB:', error);
    }
  }, [loadData, rebuildAllTrees]);

  // Delete multiple MIBs
  const removeMibs = useCallback(async (ids: string[]): Promise<void> => {
    try {
      await deleteMibs(ids);
      // Rebuild tree with remaining MIBs
      const remainingCount = await countMibs();
      if (remainingCount > 0) {
        try {
          // rebuildAllTrees publishes the new tree and MIB list itself
          await rebuildAllTrees();
        } catch {
          // Tree build failed (e.g., missing MIBs) - fall back to a full reload
          await loadData();
        }
      } else {
        // Clear tree if no MIBs remain
        await clearMergedTree();
        await loadData();
      }
    } catch (error) {
      console.error('Failed to delete MIBs:', error);
    }
  }, [loadData, rebuildAllTrees]);

  // Upload MIB from text content
  const uploadMibFromText = useCallback(async (content: string, fileName: string, skipReload = false): Promise<UploadResult> => {
    try {
      // Validate and extract module name without running a full parse on the main thread
      const validation = validateMibContent(content);
      if (!validation.isValid) {
        return {
          success: false,
          error: validation.error,
          reason: 'not-a-mib',
        };
      }

      // Look up an existing record for this file (indexed lookup, not a full read)
      const existingMib = await getMibByFileName(fileName);

      // Temporarily save as StoredMibData (nodeCount is 0)
      const mibData: StoredMibData = {
        id: existingMib ? existingMib.id : generateId(),
        fileName,
        content,
        nodeCount: 0, // Updated by rebuildAllTrees
        uploadedAt: existingMib ? existingMib.uploadedAt : Date.now(),
        lastAccessedAt: Date.now(),
        size: new Blob([content]).size,
        mibName: validation.mibName || 'UNKNOWN',
        conflicts: undefined,
      };

      await saveMib(mibData);

      // Ensure the worker receives the new/updated content on rebuild
      invalidateCachedMibs([mibData.id]);

      // Rebuild all MIBs
      if (!skipReload) {
        try {
          // rebuildAllTrees publishes the new tree and MIB list itself
          await rebuildAllTrees();
        } catch (error) {
          // rebuildAllTrees already saved error info to affected files
          await loadData();
          throw error;
        }
      }

      return { success: true };
    } catch (error) {
      console.error('Failed to upload MIB from text:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }, [loadData, rebuildAllTrees]);

  // Clear all MIBs and tree
  const clearAll = useCallback(async (): Promise<void> => {
    try {
      await clearAllMibs();
      await clearMergedTree();
      await loadData();
    } catch (error) {
      console.error('Failed to clear all MIBs:', error);
    }
  }, [loadData]);

  // Rebuild tree from all MIBs
  const rebuildTree = useCallback(async (): Promise<void> => {
    try {
      // rebuildAllTrees publishes the new tree and MIB list itself
      await rebuildAllTrees();
    } catch (error) {
      console.error('Failed to rebuild tree:', error);
      await loadData(); // Reload to show any error states
      throw error;
    }
  }, [rebuildAllTrees, loadData]);

  return {
    mibs,
    mergedTree,
    textualConventions,
    storageInfo,
    loading,
    uploadMib,
    uploadMibs,
    uploadMibFromText,
    removeMib,
    removeMibs,
    clearAll,
    rebuildTree,
  };
}
