import { describe, test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  packTree,
  unpackTree,
  clonePackedTreeForTransfer,
  getPackedTreeTransferables,
  splitDescriptions,
  DESCRIPTION_CHUNK_SIZE,
} from '../src/lib/tree-codec';
import { parseMibModule } from '../src/lib/mib-parser';
import { MibTreeBuilder } from '../src/lib/mib-tree-builder';
import type { MibNode } from '../src/types/mib';

function node(oid: string, name: string, parent: string | null, extra: Partial<MibNode> = {}): MibNode {
  return {
    oid,
    name,
    parent,
    type: 'OBJECT IDENTIFIER',
    syntax: '',
    access: '',
    status: '',
    description: '',
    children: [],
    ...extra,
  };
}

describe('packTree / unpackTree', () => {
  test('round-trips an empty tree', () => {
    expect(unpackTree(packTree([]))).toEqual([]);
  });

  test('round-trips nested nodes, shared strings and notification variables', () => {
    const leaf = node('1.3.6.1.4.1.9.1', 'leaf', '1.3.6.1.4.1.9', {
      type: 'OBJECT-TYPE',
      syntax: 'INTEGER { up(1), down(2) }',
      access: 'read-only',
      status: 'current',
      description: 'a "quoted"\nmultiline description',
      mibName: 'TEST-MIB',
      fileName: 'TEST-MIB.txt',
    });
    const trap = node('1.3.6.1.4.1.9.0.1', 'linkDown', '1.3.6.1.4.1.9.0', {
      type: 'NOTIFICATION-TYPE',
      status: 'current',
      mibName: 'TEST-MIB',
      fileName: 'TEST-MIB.txt',
      variables: ['leaf'],
    });
    const emptyVars = node('1.3.6.1.4.1.9.0.2', 'noVars', '1.3.6.1.4.1.9.0', {
      type: 'NOTIFICATION-TYPE',
      variables: [],
    });
    const trapsRoot = node('1.3.6.1.4.1.9.0', 'traps', '1.3.6.1.4.1.9', { children: [trap, emptyVars] });
    const root = node('1.3.6.1.4.1.9', 'vendor', null, { children: [trapsRoot, leaf] });
    const other = node('2', 'joint-iso-itu-t', null);

    const tree = [root, other];
    const packed = packTree(tree);

    // Low-cardinality strings are interned once
    expect(packed.strTable.filter(s => s === 'TEST-MIB')).toHaveLength(1);
    expect(unpackTree(packed)).toEqual(tree);

    const restored = unpackTree(packed);
    expect(restored[0].children[0].children[0].variables).toEqual(['leaf']);
    expect(restored[0].children[0].children[1].variables).toEqual([]);
    expect(restored[0].children[1].variables).toBeUndefined();
    expect(restored[0].children[1].mibName).toBe('TEST-MIB');
    expect(restored[1].mibName).toBeUndefined();
    // Leaf nodes share a single empty children array instead of allocating one per leaf
    expect(restored[0].children[1].children).toBe(restored[1].children);
  });

  test('preserves child order', () => {
    const children = ['5', '1', '3', '2'].map(n => node(`1.${n}`, `n${n}`, '1'));
    const tree = [node('1', 'iso', null, { children })];
    expect(unpackTree(packTree(tree))[0].children.map(c => c.name)).toEqual(['n5', 'n1', 'n3', 'n2']);
  });

  test('survives structuredClone with transferred buffers', () => {
    const tree = [node('1', 'iso', null, { children: [node('1.3', 'org', '1', { mibName: 'X' })] })];
    const packed = packTree(tree);
    const cloned = structuredClone(packed, { transfer: getPackedTreeTransferables(packed) });
    // The source buffers are detached after a transfer
    expect(packed.parentIdx.byteLength).toBe(0);
    expect(unpackTree(cloned)).toEqual(tree);
  });

  test('clonePackedTreeForTransfer keeps original intact after transferring the clone', () => {
    const tree = [node('1', 'iso', null, { children: [node('1.3', 'org', '1', { mibName: 'X' })] })];
    const original = packTree(tree);
    const forTransfer = clonePackedTreeForTransfer(original);
    const received = structuredClone(forTransfer, { transfer: getPackedTreeTransferables(forTransfer) });

    // Transfer detached the clone's buffers, leaving the original ready for persistence
    expect(forTransfer.parentIdx.byteLength).toBe(0);
    expect(original.parentIdx.byteLength).toBeGreaterThan(0);
    expect(unpackTree(original)).toEqual(tree);
    expect(unpackTree(received)).toEqual(tree);
  });

  test('round-trips the tree built from the test fixtures', () => {
    const dir = join(import.meta.dir, '..', 'test-data', 'mibs');
    const modules = readdirSync(dir)
      .filter(name => name.endsWith('.txt') && name !== 'TEST-MISSING-DEP-MIB.txt')
      .sort()
      .map(name => parseMibModule(readFileSync(join(dir, name), 'utf-8'), name));
    const tree = new MibTreeBuilder().buildTree(modules);
    expect(tree.length).toBeGreaterThan(0);
    expect(unpackTree(packTree(tree))).toEqual(tree);
  });
});

describe('lazy descriptions', () => {
  const tree = [
    node('1', 'iso', null, {
      description: 'root text',
      children: [
        node('1.1', 'a', '1', { description: 'first child' }),
        node('1.2', 'b', '1', { description: '' }),
      ],
    }),
  ];

  test('unpacks without descriptions, pointing each node at its index', () => {
    const packed = packTree(tree);
    const lazy = unpackTree(packed, { lazyDescriptions: true });
    const flat = [lazy[0], ...lazy[0].children];
    expect(flat.map(n => n.description)).toEqual(['', '', '']);
    expect(flat.map(n => packed.descriptions![n.descriptionIndex!])).toEqual([
      'root text',
      'first child',
      '',
    ]);
  });

  test('splits descriptions into chunks and leaves a version 2 tree', () => {
    const many = Array.from({ length: DESCRIPTION_CHUNK_SIZE + 5 }, (_, i) =>
      node(`1.${i}`, `n${i}`, null, { description: `d${i}` })
    );
    const { packed, chunks } = splitDescriptions(packTree(many));
    expect(packed.version).toBe(2);
    expect(packed.descriptions).toBeUndefined();
    expect(chunks.map(c => c.length)).toEqual([DESCRIPTION_CHUNK_SIZE, 5]);
    expect(chunks[1][4]).toBe(`d${DESCRIPTION_CHUNK_SIZE + 4}`);

    // A version 2 tree can only be unpacked lazily
    const restored = unpackTree(packed);
    expect(restored[3].descriptionIndex).toBe(3);
    expect(restored[3].description).toBe('');
  });

  test('leaves share one frozen empty children array', () => {
    const restored = unpackTree(packTree(tree), { lazyDescriptions: true });
    const [a, b] = restored[0].children;
    expect(a.children).toBe(b.children);
    expect(Object.isFrozen(a.children)).toBe(true);
  });
});

// Every data field declared on MibNode must survive the packed format, which
// is what the worker posts and what IndexedDB stores. A field added to the type
// but not to the codec would otherwise vanish silently after the first rebuild.
describe('codec covers every MibNode field', () => {
  const VIEW_ONLY = new Set(['children', 'isExpanded', 'descriptionIndex']);
  const source = readFileSync(join(import.meta.dir, '..', 'src', 'types', 'mib.ts'), 'utf-8');
  const body = source.slice(source.indexOf('export interface MibNode'));
  const fields = [...body.slice(0, body.indexOf('\n}')).matchAll(/^\s+(\w+)\??:\s*([^;]+);/gm)]
    .map(m => ({ name: m[1], type: m[2].trim() }))
    .filter(f => !VIEW_ONLY.has(f.name));

  const sample = (name: string, type: string): unknown => {
    if (name === 'oid') return '1.3.6.1.4.1.42.1';
    if (name === 'parent') return '1.3.6.1.4.1.42';
    if (/\[\]$/.test(type)) return [`${name}-a`, `${name}-b`];
    if (/^string/.test(type)) return `${name}-value`;
    if (/^number/.test(type)) return 7;
    if (/^boolean/.test(type)) return true;
    throw new Error(`no sample value for MibNode.${name}: ${type}; extend this test`);
  };

  test.each(fields.map(f => [f.name, f.type]))('MibNode.%s round-trips', (name, type) => {
    const leaf = node('1.3.6.1.4.1.42.1', 'leaf', '1.3.6.1.4.1.42');
    (leaf as unknown as Record<string, unknown>)[name] = sample(name, type);
    const root = node('1.3.6.1.4.1.42', 'root', null, { children: [leaf] });
    const back = unpackTree(structuredClone(packTree([root])))[0].children[0] as unknown as Record<string, unknown>;
    expect(back[name]).toEqual(sample(name, type));
  });
});
