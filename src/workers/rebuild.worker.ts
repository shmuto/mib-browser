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
import { packTree, getPackedTreeTransferables, estimateMergedTreeSize } from '../lib/tree-codec';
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

  try {
    await runRebuild(input, result => {
      const { tree, ...rest } = result;
      const packedTree = packTree(tree);
      const treeByteSize = rest.ok
        ? estimateMergedTreeSize(packedTree, rest.textualConventions)
        : 0;
      ctx.postMessage(
        { type: 'result', requestId, ...rest, packedTree, treeByteSize } satisfies RebuildResponse,
        getPackedTreeTransferables(packedTree)
      );
    });
    ctx.postMessage({ type: 'persisted', requestId } satisfies RebuildResponse);
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      requestId,
      message: error instanceof Error ? error.message : 'Unknown error',
    } satisfies RebuildResponse);
  }
};
