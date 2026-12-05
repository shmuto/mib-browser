/**
 * Compact string-interned columnar encoding for `MibNode[]` trees.
 *
 * Structured-cloning a nested tree of 60k+ `MibNode` objects (across the Web
 * Worker boundary or into IndexedDB) walks ~800k object properties and repeats
 * low-cardinality strings (`type`, `syntax`, `access`, `status`, `mibName`,
 * `fileName`) tens of thousands of times.
 *
 * Packing the tree into flat arrays + TypedArrays + a shared string table cuts
 * structured-clone time by ~5x, lets the worker transfer the TypedArray buffers
 * zero-copy, and keeps IndexedDB records smaller and faster to read on startup.
 */

import type { MibNode, TextualConvention } from '../types/mib';
import { estimateValueByteSize } from './storage';

export const MERGED_TREE_RECORD_KEY = 'merged-tree';

/**
 * Descriptions are the largest part of a tree (about half of its memory on
 * the main thread), and only one of them is on screen at a time. So IndexedDB
 * keeps them apart from the tree, in records of this many, and the main thread
 * reads them on demand instead of holding them all (see lib/description-store).
 */
export const DESCRIPTION_CHUNK_SIZE = 1024;

export interface PackedMibTree {
  /**
   * 1: `descriptions` holds every node's description. This is what the worker
   *    sends, and what was persisted before descriptions were stored apart.
   * 2: the descriptions are stored in separate records; `descriptions` is absent.
   */
  version: 1 | 2;
  strTable: string[];
  oids: string[];
  names: string[];
  descriptions?: string[];
  parentIdx: Int32Array;
  typeId: Uint32Array;
  syntaxId: Uint32Array;
  accessId: Uint32Array;
  statusId: Uint32Array;
  mibNameId: Uint32Array;
  fileNameId: Uint32Array;
  variables: Array<[number, string[]]>;
}

function countNodes(roots: MibNode[]): number {
  let count = 0;
  const stack: MibNode[] = [];
  for (let i = 0; i < roots.length; i++) stack.push(roots[i]);
  while (stack.length > 0) {
    const node = stack.pop()!;
    count++;
    const children = node.children;
    for (let i = 0; i < children.length; i++) stack.push(children[i]);
  }
  return count;
}

export function packTree(roots: MibNode[]): PackedMibTree {
  const count = countNodes(roots);
  const strTable: string[] = [''];
  const strMap = new Map<string, number>([['', 0]]);

  const intern = (value: string | undefined): number => {
    if (!value) return 0;
    let id = strMap.get(value);
    if (id === undefined) {
      id = strTable.length;
      strTable.push(value);
      strMap.set(value, id);
    }
    return id;
  };

  const oids = new Array<string>(count);
  const names = new Array<string>(count);
  const descriptions = new Array<string>(count);
  const parentIdx = new Int32Array(count);
  const typeId = new Uint32Array(count);
  const syntaxId = new Uint32Array(count);
  const accessId = new Uint32Array(count);
  const statusId = new Uint32Array(count);
  const mibNameId = new Uint32Array(count);
  const fileNameId = new Uint32Array(count);
  const variables: Array<[number, string[]]> = [];

  let idx = 0;
  const walk = (node: MibNode, pIdx: number) => {
    const i = idx++;
    parentIdx[i] = pIdx;
    oids[i] = node.oid;
    names[i] = node.name;
    descriptions[i] = node.description;
    typeId[i] = intern(node.type);
    syntaxId[i] = intern(node.syntax);
    accessId[i] = intern(node.access);
    statusId[i] = intern(node.status);
    mibNameId[i] = intern(node.mibName);
    fileNameId[i] = intern(node.fileName);
    if (node.variables !== undefined) {
      variables.push([i, node.variables]);
    }

    const children = node.children;
    for (let c = 0; c < children.length; c++) {
      walk(children[c], i);
    }
  };

  for (let r = 0; r < roots.length; r++) {
    walk(roots[r], -1);
  }

  return {
    version: 1,
    strTable,
    oids,
    names,
    descriptions,
    parentIdx,
    typeId,
    syntaxId,
    accessId,
    statusId,
    mibNameId,
    fileNameId,
    variables,
  };
}

// Shared immutable empty array for leaf nodes (~95%+ of a MIB tree)
const EMPTY_CHILDREN: MibNode[] = Object.freeze([]) as unknown as MibNode[];

export interface UnpackOptions {
  /**
   * Leave descriptions out of the nodes and point each node at its index in
   * the description store instead. Implied for a version 2 tree.
   */
  lazyDescriptions?: boolean;
}

export function unpackTree(packed: PackedMibTree, options: UnpackOptions = {}): MibNode[] {
  const {
    strTable,
    oids,
    names,
    descriptions,
    parentIdx,
    typeId,
    syntaxId,
    accessId,
    statusId,
    mibNameId,
    fileNameId,
    variables,
  } = packed;

  const lazy = options.lazyDescriptions || descriptions === undefined;
  const count = names.length;
  const nodes = new Array<MibNode>(count);
  const roots: MibNode[] = [];

  for (let i = 0; i < count; i++) {
    const pIdx = parentIdx[i];
    const mibId = mibNameId[i];
    const fileId = fileNameId[i];
    const node: MibNode = {
      oid: oids[i],
      name: names[i],
      parent: pIdx === -1 ? null : oids[pIdx],
      type: strTable[typeId[i]],
      syntax: strTable[syntaxId[i]],
      access: strTable[accessId[i]],
      status: strTable[statusId[i]],
      description: lazy ? '' : descriptions![i],
      // Every property is set here, even when undefined, so that all nodes
      // share one object shape with every field stored in the object itself.
      // A property added later goes to a separate property array per node.
      descriptionIndex: lazy ? i : undefined,
      children: EMPTY_CHILDREN,
      mibName: mibId ? strTable[mibId] : undefined,
      fileName: fileId ? strTable[fileId] : undefined,
      variables: undefined,
    };
    nodes[i] = node;
    if (pIdx === -1) {
      roots.push(node);
    } else {
      const parent = nodes[pIdx];
      if (parent.children === EMPTY_CHILDREN) {
        parent.children = [node];
      } else {
        parent.children.push(node);
      }
    }
  }

  for (let i = 0; i < variables.length; i++) {
    const [nodeIdx, vars] = variables[i];
    nodes[nodeIdx].variables = vars;
  }

  return roots;
}

/**
 * Shallow-clone a PackedMibTree with fresh TypedArray copies so one copy's
 * buffers can be transferred across the Worker boundary while the original
 * stays intact for IndexedDB persistence — avoiding a second full `packTree`.
 */
export function clonePackedTreeForTransfer(packed: PackedMibTree): PackedMibTree {
  return {
    version: packed.version,
    strTable: packed.strTable,
    oids: packed.oids,
    names: packed.names,
    descriptions: packed.descriptions,
    parentIdx: new Int32Array(packed.parentIdx),
    typeId: new Uint32Array(packed.typeId),
    syntaxId: new Uint32Array(packed.syntaxId),
    accessId: new Uint32Array(packed.accessId),
    statusId: new Uint32Array(packed.statusId),
    mibNameId: new Uint32Array(packed.mibNameId),
    fileNameId: new Uint32Array(packed.fileNameId),
    variables: packed.variables,
  };
}

/**
 * Split a packed tree into the part kept in the tree record and its
 * descriptions, cut into chunks of DESCRIPTION_CHUNK_SIZE for storage.
 */
export function splitDescriptions(packed: PackedMibTree): {
  packed: PackedMibTree;
  chunks: string[][];
} {
  const { descriptions = [], ...rest } = packed;
  const chunks: string[][] = [];
  for (let i = 0; i < descriptions.length; i += DESCRIPTION_CHUNK_SIZE) {
    chunks.push(descriptions.slice(i, i + DESCRIPTION_CHUNK_SIZE));
  }
  return { packed: { ...rest, version: 2 }, chunks };
}

export function getPackedTreeTransferables(packed: PackedMibTree): Transferable[] {
  return [
    packed.parentIdx.buffer,
    packed.typeId.buffer,
    packed.syntaxId.buffer,
    packed.accessId.buffer,
    packed.statusId.buffer,
    packed.mibNameId.buffer,
    packed.fileNameId.buffer,
  ];
}

/**
 * Estimate the byte size of the IndexedDB record persisted for a packed tree
 * and its textual conventions.
 */
export function estimateMergedTreeSize(
  packedTree: PackedMibTree,
  textualConventions: TextualConvention[] = []
): number {
  return estimateValueByteSize({
    id: MERGED_TREE_RECORD_KEY,
    packedTree,
    textualConventions,
  });
}
