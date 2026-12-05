/**
 * Drives the rebuild worker from the main thread.
 *
 * The worker keeps the parse cache, so file contents are only sent for files it
 * has not seen — posting every stored MIB across the boundary costs about as
 * much as parsing them (~95 ms for 5 MB), which would undo the point of moving
 * the work off the main thread.
 *
 * The worker is shut down once it has been idle for WORKER_IDLE_MS. Its parse
 * cache holds every file's content and parse - as much memory as the rest of
 * the app put together - and is only worth keeping across rebuilds that come
 * close together, such as the files of one batch. A rebuild after that sends
 * the contents again and re-parses (about 0.3 s per 20 MB, off the main thread).
 *
 * Falls back to running the same pipeline inline if a worker cannot be created.
 */

import type { StoredMibMeta } from '../types/mib';
import { getMibsByIds } from './indexeddb';
import { runRebuild, clearParseCache } from './rebuild';
import type { RebuildInputMib, RebuildResult } from './rebuild';
import { packTree, unpackTree, estimateMergedTreeSize } from './tree-codec';
import { beginDescriptionTree, releasePendingDescriptions } from './description-store';
import type { RebuildRequest, RebuildResponse } from '../workers/rebuild.worker';

type ResultHandler = (result: RebuildResult) => void;

/** How long the worker, and the parse cache in it, outlives its last rebuild */
export const WORKER_IDLE_MS = 10_000;

let worker: Worker | null = null;
let workerUnavailable = false;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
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

function cancelIdleShutdown(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

// Shut the worker down once nothing has used it for a while
function scheduleIdleShutdown(): void {
  cancelIdleShutdown();
  if (!worker || pendingRequests.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pendingRequests.size === 0) resetWorker();
  }, WORKER_IDLE_MS);
  // Never keep a non-browser runtime (tests) alive just for this
  (idleTimer as { unref?: () => void }).unref?.();
}

function getWorker(): Worker | null {
  if (workerUnavailable) return null;
  cancelIdleShutdown();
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
  cancelIdleShutdown();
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

/** A record to rebuild from. The content is read from IndexedDB when absent. */
export type RebuildSourceMib = StoredMibMeta & { content?: string };

/**
 * Content is only sent for files the worker has not cached, and only those
 * are read from IndexedDB.
 */
async function toInput(mibs: RebuildSourceMib[], sendAll: boolean): Promise<RebuildInputMib[]> {
  const needed = mibs.filter(mib => sendAll || !idsKnownToWorker.has(mib.id));
  const toLoad = needed.filter(mib => mib.content === undefined).map(mib => mib.id);
  const loaded = new Map<string, string>();
  if (toLoad.length > 0) {
    for (const record of await getMibsByIds(toLoad)) loaded.set(record.id, record.content);
  }
  const neededIds = new Set(needed.map(mib => mib.id));
  return mibs.map(mib => ({
    id: mib.id,
    fileName: mib.fileName,
    mibName: mib.mibName,
    content: neededIds.has(mib.id) ? mib.content ?? loaded.get(mib.id) : undefined,
  }));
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
    let descriptionToken: number | null = null;

    const cleanup = () => {
      activeWorker.removeEventListener('message', handler);
      pendingRequests.delete(requestId);
      invalidatedDuringRequest.delete(requestId);
      scheduleIdleShutdown();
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
        // The tree is kept without its descriptions. They stay in memory only
        // until the worker has written them, and are read from IndexedDB after.
        const result: RebuildResult = {
          ...rest,
          tree: unpackTree(packedTree, { lazyDescriptions: true }),
          treeByteSize,
        };
        received = result;

        // The caller has to resend with content; do not publish this one
        if (!result.missingContentIds?.length) {
          descriptionToken = beginDescriptionTree(packedTree.descriptions ?? []);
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
      if (descriptionToken !== null) releasePendingDescriptions(descriptionToken);
      cleanup();
      resolve(received ?? { ok: false, tree: [], files: [], errorFiles: [], cachedIds: [] });
    };

    activeWorker.addEventListener('message', handler);
    activeWorker.postMessage({ requestId, input: { mibs } } satisfies RebuildRequest);
  });
}

// toInput for when every content the worker needs is on the records
function toInputSync(mibs: RebuildSourceMib[]): RebuildInputMib[] {
  return mibs.map(mib => ({
    id: mib.id,
    fileName: mib.fileName,
    mibName: mib.mibName,
    content: idsKnownToWorker.has(mib.id) ? undefined : mib.content,
  }));
}

/**
 * Run the pipeline on this thread, leaving the same memory behind as the
 * worker path would: a tree without descriptions, and no parse cache.
 */
async function rebuildOnMainThread(
  mibs: RebuildSourceMib[],
  onResult: ResultHandler
): Promise<RebuildResult> {
  let descriptionToken: number | null = null;
  const toLazy = (result: RebuildResult): RebuildResult => {
    const packed = packTree(result.tree);
    descriptionToken = beginDescriptionTree(packed.descriptions ?? []);
    return { ...result, tree: unpackTree(packed, { lazyDescriptions: true }) };
  };

  try {
    const input = await toInput(mibs, true);
    const result = await runRebuild({ mibs: input }, r => onResult(toLazy(r)));
    if (descriptionToken !== null) releasePendingDescriptions(descriptionToken);
    return { ...result, tree: [] };
  } finally {
    clearParseCache();
  }
}

/**
 * Rebuild the merged tree from the given MIBs.
 *
 * `onResult` fires as soon as the tree is ready, before it has been persisted.
 * The returned promise settles once the write has finished.
 */
export async function requestRebuild(
  mibs: RebuildSourceMib[],
  onResult: ResultHandler
): Promise<RebuildResult> {
  const activeWorker = getWorker();

  if (!activeWorker) {
    return rebuildOnMainThread(mibs, onResult);
  }

  let result: RebuildResult;
  try {
    const anyToLoad = mibs.some(mib => mib.content === undefined && !idsKnownToWorker.has(mib.id));
    // Posted without an await when nothing has to be read, so the request
    // goes out in the same tick
    const input = anyToLoad ? await toInput(mibs, false) : toInputSync(mibs);
    result = await postRebuild(activeWorker, input, onResult);
  } catch (error) {
    // The worker died mid-request. Its cache died with it, so finish the job
    // on this thread rather than leaving the caller with nothing.
    console.warn('Rebuild worker failed, running on the main thread:', error);
    return rebuildOnMainThread(mibs, onResult);
  }

  // The worker lost a cache entry we thought it had - resend everything once
  if (result.missingContentIds?.length) {
    idsKnownToWorker = new Set();
    result = await postRebuild(activeWorker, await toInput(mibs, true), onResult);
  }

  return result;
}
