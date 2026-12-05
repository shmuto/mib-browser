/// <reference lib="webworker" />
/**
 * Runs the rebuild pipeline off the main thread.
 *
 * Two messages come back per request: the result as soon as it is ready, then
 * a `persisted` message once the merged tree has been written. Splitting them
 * lets the UI render the new tree while the write is still going on, on this
 * thread rather than the main one.
 */

import { runRebuild } from '../lib/rebuild';
import type { RebuildInput, RebuildResult } from '../lib/rebuild';
import { savePackedMergedTree } from '../lib/indexeddb';
import {
  packTree,
  clonePackedTreeForTransfer,
  getPackedTreeTransferables,
  estimateMergedTreeSize,
} from '../lib/tree-codec';
import type { PackedMibTree } from '../lib/tree-codec';

export interface RebuildRequest {
  requestId: number;
  input: RebuildInput;
}

export type RebuildResponse =
  | ({ type: 'result'; requestId: number; packedTree: PackedMibTree } & Omit<RebuildResult, 'tree'>)
  | { type: 'persisted'; requestId: number }
  | { type: 'error'; requestId: number; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (event: MessageEvent<RebuildRequest>) => {
  const { requestId, input } = event.data;
  let packedForPersist: PackedMibTree | null = null;

  try {
    await runRebuild(
      input,
      result => {
        const { tree, ...rest } = result;
        const packed = packTree(tree);
        const treeByteSize = rest.ok
          ? estimateMergedTreeSize(packed, rest.textualConventions)
          : 0;
        // Only successful builds persist the tree; keep `packed` intact for
        // IndexedDB and transfer a lightweight buffer-cloned copy to the UI.
        if (rest.ok) {
          packedForPersist = packed;
          const packedForPost = clonePackedTreeForTransfer(packed);
          ctx.postMessage(
            { type: 'result', requestId, ...rest, packedTree: packedForPost, treeByteSize } satisfies RebuildResponse,
            getPackedTreeTransferables(packedForPost)
          );
        } else {
          ctx.postMessage(
            { type: 'result', requestId, ...rest, packedTree: packed, treeByteSize } satisfies RebuildResponse,
            getPackedTreeTransferables(packed)
          );
        }
      },
      {
        persistTree: async (tree, textualConventions) => {
          const packed = packedForPersist ?? packTree(tree);
          packedForPersist = null;
          return savePackedMergedTree(packed, textualConventions);
        },
      }
    );
    ctx.postMessage({ type: 'persisted', requestId } satisfies RebuildResponse);
  } catch (error) {
    packedForPersist = null;
    ctx.postMessage({
      type: 'error',
      requestId,
      message: error instanceof Error ? error.message : 'Unknown error',
    } satisfies RebuildResponse);
  }
};
