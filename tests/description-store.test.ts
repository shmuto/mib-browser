import { describe, test, expect } from 'bun:test';
import {
  beginDescriptionTree,
  getNodeDescription,
  findDescriptionMatches,
  hasLazyDescription,
} from '../src/lib/description-store';
import type { MibNode } from '../src/types/mib';

function lazyNode(descriptionIndex: number): MibNode {
  return {
    oid: `1.${descriptionIndex}`,
    name: `n${descriptionIndex}`,
    parent: null,
    type: 'OBJECT-TYPE',
    syntax: '',
    access: '',
    status: '',
    description: '',
    descriptionIndex,
    children: [],
  };
}

// Only the in-memory window is covered here: the IndexedDB path needs a browser
describe('description-store, before the tree is persisted', () => {
  test('reads descriptions handed over with the tree', async () => {
    beginDescriptionTree(['first', '', 'Third One']);
    expect(await getNodeDescription(lazyNode(0))).toBe('first');
    expect(await getNodeDescription(lazyNode(1))).toBe('');
    expect(await getNodeDescription(lazyNode(5))).toBe('');
  });

  test('matches descriptions by index', async () => {
    beginDescriptionTree(['alpha beta', '', 'BETA gamma', 'delta']);
    const matches = await findDescriptionMatches(/beta/i);
    expect(Array.from(matches).sort()).toEqual([0, 2]);
  });

  test('a node that carries its own description is answered from it', async () => {
    const own: MibNode = { ...lazyNode(0), description: 'inline', descriptionIndex: undefined };
    expect(hasLazyDescription(own)).toBe(false);
    expect(await getNodeDescription(own)).toBe('inline');
  });
});
