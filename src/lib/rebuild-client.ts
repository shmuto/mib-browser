/**
 * Drives the rebuild worker from the main thread.
 *
 * The worker keeps the parse cache, so file contents are only sent for files it
 * has not seen — posting every stored MIB across the boundary costs about as
 * much as parsing them (~95 ms for 5 MB), which would undo the point of moving
 * the work off the main thread.
 *
 * Falls back to running the same pipeline inline if a worker cannot be created.
 */

import type { StoredMibMetadata } from '../types/mib';
import { runRebuild, clearParseCache } from './rebuild';
import type { RebuildInputMib, RebuildResult } from './rebuild';
import { unpackTree, estimateMergedTreeSize } from './tree-codec';
import type { RebuildRequest, RebuildResponse } from '../workers/rebuild.worker';

export type RebuildMibInput = StoredMibMetadata & { content?: string };
export type ContentLoader = (ids: string[]) => Promise<Map<string, string>>;

type ResultHandler = (result: RebuildResult) => void;

let worker: Worker | null = null;
let workerUnavailable = false;
let nextRequestId = 1;

// Requests posted to the worker that have not settled yet. A worker that dies
// mid-request answers nothing, so without this the rebuild promise never
// settles and the UI waits on it forever.
const pendingRequests = new Map<number, (error: Error) => void>();

// Ids whose content the worker has already parsed and cached
let idsKnownToWorker = new Set<string>();

// Ids invalidated while each in-flight request is running, so a stale
// `cachedIds` list from that request cannot mark them as cached again.
const invalidatedDuringRequest = new Map<number, Set<string>>();

function getWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (worker) return worker;

  try {
    worker = new Worker(new URL('../workers/rebuild.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onerror = () => {
      // A worker that failed at runtime cannot be trusted to hold the cache
      resetWorker();
    };
    return worker;
  } catch (error) {
    console.warn('Rebuild worker unavailable, running on the main thread:', error);
    workerUnavailable = true;
    return null;
  }
}

function resetWorker(reason = 'The rebuild worker stopped unexpectedly'): void {
  worker?.terminate();
  worker = null;
  idsKnownToWorker = new Set();
  invalidatedDuringRequest.clear();

  // Fail everything that was waiting on the worker we just dropped
  const waiting = Array.from(pendingRequests.values());
  pendingRequests.clear();
  waiting.forEach(fail => fail(new Error(reason)));
}

/**
 * Release all cached parses by terminating the rebuild worker and clearing the
 * main-thread fallback cache (e.g. after clearing or deleting all MIBs).
 */
export function clearRebuildCache(): void {
  clearParseCache();
  if (pendingRequests.size > 0) {
    resetWorker('Rebuild cancelled: MIB storage cleared');
  } else {
    worker?.terminate();
    worker = null;
    idsKnownToWorker = new Set();
    invalidatedDuringRequest.clear();
  }
}

/**
 * Mark MIB ids as modified so the next rebuild sends their updated content to
 * the worker instead of relying on its previously cached parse.
 */
export function invalidateCachedMibs(ids: Iterable<string>): void {
  for (const id of ids) {
    idsKnownToWorker.delete(id);
    for (const invalidated of invalidatedDuringRequest.values()) {
      invalidated.add(id);
    }
  }
}

function getIdsNeedingContent(
  mibs: RebuildMibInput[],
  sendAll: boolean,
  requiredIds?: Set<string>
): string[] {
  const ids: string[] = [];
  for (const mib of mibs) {
    const needs = sendAll || (requiredIds ? requiredIds.has(mib.id) : !idsKnownToWorker.has(mib.id));
    if (needs && mib.content === undefined) {
      ids.push(mib.id);
    }
  }
  return ids;
}

/** Content is only sent for files the worker has not cached */
function buildInput(
  mibs: RebuildMibInput[],
  sendAll: boolean,
  loaded?: Map<string, string>,
  requiredIds?: Set<string>
): RebuildInputMib[] {
  return mibs.map(mib => {
    const needs = sendAll || (requiredIds ? requiredIds.has(mib.id) : !idsKnownToWorker.has(mib.id));
    return {
      id: mib.id,
      fileName: mib.fileName,
      mibName: mib.mibName,
      content: needs ? (mib.content ?? loaded?.get(mib.id)) : undefined,
    };
  });
}

function postRebuild(
  activeWorker: Worker,
  mibs: RebuildInputMib[],
  onResult: ResultHandler
): Promise<RebuildResult> {
  const requestId = nextRequestId++;
  invalidatedDuringRequest.set(requestId, new Set());

  return new Promise((resolve, reject) => {
    let received: RebuildResult | null = null;

    const cleanup = () => {
      activeWorker.removeEventListener('message', handler);
      pendingRequests.delete(requestId);
      invalidatedDuringRequest.delete(requestId);
    };

    pendingRequests.set(requestId, error => {
      activeWorker.removeEventListener('message', handler);
      invalidatedDuringRequest.delete(requestId);
      reject(error);
    });

    const handler = (event: MessageEvent<RebuildResponse>) => {
      const message = event.data;
      if (message.requestId !== requestId) return;

      if (message.type === 'error') {
        cleanup();
        reject(new Error(message.message));
        return;
      }

      if (message.type === 'result') {
        const { type: _type, requestId: _id, packedTree, ...rest } = message;
        const treeByteSize =
          rest.treeByteSize ??
          (rest.ok ? estimateMergedTreeSize(packedTree, rest.textualConventions) : 0);
        const result: RebuildResult = {
          ...rest,
          tree: unpackTree(packedTree),
          treeByteSize,
        };
        received = result;

        // The caller has to resend with content; do not publish this one
        if (!result.missingContentIds?.length) {
          const nextKnown = new Set(result.cachedIds);
          const invalidated = invalidatedDuringRequest.get(requestId);
          if (invalidated) {
            for (const id of invalidated) {
              nextKnown.delete(id);
            }
          }
          idsKnownToWorker = nextKnown;
          onResult(result);
        }
        return;
      }

      // persisted
      cleanup();
      resolve(received ?? { ok: false, tree: [], files: [], errorFiles: [], cachedIds: [] });
    };

    activeWorker.addEventListener('message', handler);
    activeWorker.postMessage({ requestId, input: { mibs } } satisfies RebuildRequest);
  });
}

/**
 * Rebuild the merged tree from the given MIBs.
 *
 * `onResult` fires as soon as the tree is ready, before it has been persisted.
 * The returned promise settles once the write has finished.
 */
export async function requestRebuild(
  mibs: RebuildMibInput[],
  onResult: ResultHandler,
  loadContents?: ContentLoader
): Promise<RebuildResult> {
  const activeWorker = getWorker();

  if (!activeWorker) {
    const idsToLoad = loadContents ? getIdsNeedingContent(mibs, true) : [];
    const loaded = idsToLoad.length > 0 && loadContents ? await loadContents(idsToLoad) : undefined;
    return runRebuild({ mibs: buildInput(mibs, true, loaded) }, onResult);
  }

  let result: RebuildResult;
  try {
    const idsToLoad = loadContents ? getIdsNeedingContent(mibs, false) : [];
    const loaded = idsToLoad.length > 0 && loadContents ? await loadContents(idsToLoad) : undefined;
    result = await postRebuild(activeWorker, buildInput(mibs, false, loaded), onResult);
  } catch (error) {
    // The worker died mid-request. Its cache died with it, so finish the job
    // on this thread rather than leaving the caller with nothing.
    console.warn('Rebuild worker failed, running on the main thread:', error);
    const idsToLoad = loadContents ? getIdsNeedingContent(mibs, true) : [];
    const loaded = idsToLoad.length > 0 && loadContents ? await loadContents(idsToLoad) : undefined;
    return runRebuild({ mibs: buildInput(mibs, true, loaded) }, onResult);
  }

  // The worker lost a cache entry we thought it had - resend missing contents once
  if (result.missingContentIds?.length) {
    const missingSet = new Set(result.missingContentIds);
    for (const id of missingSet) idsKnownToWorker.delete(id);
    const idsToLoad = loadContents ? getIdsNeedingContent(mibs, false, missingSet) : [];
    const loaded = idsToLoad.length > 0 && loadContents ? await loadContents(idsToLoad) : undefined;
    result = await postRebuild(
      activeWorker,
      buildInput(mibs, false, loaded, missingSet),
      onResult
    );
  }

  return result;
}
