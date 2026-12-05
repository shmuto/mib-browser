/**
 * Node descriptions for the tree shown on the main thread.
 *
 * Descriptions are about half of a tree's memory, yet only one is on screen at
 * a time, so the main thread does not hold them: nodes carry a
 * `descriptionIndex`, and the text is read from IndexedDB when it is needed.
 *
 * There is one window where the descriptions are not in IndexedDB yet: a
 * rebuild hands its tree over before the worker has finished writing it. For
 * that window the descriptions that came with the tree are held here, and
 * dropped once the write has finished.
 */

import type { MibNode } from '../types/mib';
import { DESCRIPTION_CHUNK_SIZE } from './tree-codec';
import { loadDescriptionChunk, forEachDescriptionChunk } from './indexeddb';

// Descriptions of the current tree while it is still being written
let pending: string[] | null = null;
// Bumped whenever the tree changes, so a read that started against an older
// tree is not cached against the new one
let generation = 0;
// The chunk read last. Selecting nodes one after another tends to stay inside
// one subtree, and so inside one chunk.
let cachedChunk: { generation: number; index: number; descriptions: string[] } | null = null;

/**
 * Start a new tree. Pass the descriptions that came with it when they are not
 * persisted yet, or null when IndexedDB already holds them.
 * Returns a token for releasePendingDescriptions.
 */
export function beginDescriptionTree(pendingDescriptions: string[] | null): number {
  generation++;
  pending = pendingDescriptions;
  cachedChunk = null;
  return generation;
}

/** The tree started under `token` has been written: drop the in-memory copy */
export function releasePendingDescriptions(token: number): void {
  if (token === generation) pending = null;
}

/** Whether a node's description has to be read with getNodeDescription */
export function hasLazyDescription(node: MibNode): boolean {
  return node.descriptionIndex !== undefined;
}

export async function getNodeDescription(node: MibNode): Promise<string> {
  const index = node.descriptionIndex;
  if (index === undefined) return node.description;
  if (pending) return pending[index] ?? '';

  const chunkIndex = Math.floor(index / DESCRIPTION_CHUNK_SIZE);
  const offset = index % DESCRIPTION_CHUNK_SIZE;

  if (cachedChunk && cachedChunk.generation === generation && cachedChunk.index === chunkIndex) {
    return cachedChunk.descriptions[offset] ?? '';
  }

  const startedAt = generation;
  const descriptions = await loadDescriptionChunk(chunkIndex);
  if (!descriptions) return '';
  if (startedAt === generation) {
    cachedChunk = { generation, index: chunkIndex, descriptions };
  }
  return descriptions[offset] ?? '';
}

/**
 * The description indexes whose text matches `pattern`.
 * Reads the stored descriptions a chunk at a time, so a search never holds
 * all of them at once.
 */
export async function findDescriptionMatches(pattern: RegExp): Promise<Set<number>> {
  const matches = new Set<number>();

  if (pending) {
    const descriptions = pending;
    for (let i = 0; i < descriptions.length; i++) {
      const text = descriptions[i];
      if (text !== '' && pattern.test(text)) matches.add(i);
    }
    return matches;
  }

  await forEachDescriptionChunk((chunkIndex, descriptions) => {
    const base = chunkIndex * DESCRIPTION_CHUNK_SIZE;
    for (let i = 0; i < descriptions.length; i++) {
      const text = descriptions[i];
      if (text !== '' && pattern.test(text)) matches.add(base + i);
    }
  });
  return matches;
}
