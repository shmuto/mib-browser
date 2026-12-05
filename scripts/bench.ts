/**
 * Library-level benchmark: parse, build, filter, pack and unpack a synthetic
 * corpus outside the browser.
 *
 *   bun run bench [modules=400] [objects-per-module=150]
 *
 * Compare against a run on main before and after a performance change.
 * In-browser costs (IndexedDB writes, worker transfer, rendering) need the
 * DevTools Performance panel with the same corpus: see test-data/README.md.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { parseMibModule, flattenTree, filterTreeByQuery } from '../src/lib/mib-parser';
import { MibTreeBuilder } from '../src/lib/mib-tree-builder';
import { packTree, unpackTree } from '../src/lib/tree-codec';

const modules = process.argv[2] ?? '400';
const objects = process.argv[3] ?? '150';
const dir = mkdtempSync(join(tmpdir(), 'mib-bench-'));
const gen = spawnSync('node', [join(import.meta.dir, '../test-data/generate-large-corpus.mjs'), modules, objects, dir]);
if (gen.status !== 0) throw new Error(gen.stderr.toString());

const files = readdirSync(dir).map(name => ({ name, content: readFileSync(join(dir, name), 'utf-8') }));
rmSync(dir, { recursive: true });
const megabytes = files.reduce((sum, f) => sum + f.content.length, 0) / 1e6;

function time<T>(label: string, fn: () => T, runs = 5): T {
  let result!: T;
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    result = fn();
    best = Math.min(best, performance.now() - start);
  }
  console.log(`${label.padEnd(28)} ${best.toFixed(1).padStart(8)} ms (best of ${runs})`);
  return result;
}

const parsed = time('parseMibModule (all files)', () => files.map(f => parseMibModule(f.content, f.name)));
const tree = time('MibTreeBuilder.buildTree', () => new MibTreeBuilder().buildTree(parsed));
const nodes = time('flattenTree', () => flattenTree(tree));
time('filterTreeByQuery (name)', () => filterTreeByQuery(tree, 'gen1'));
const packed = time('packTree', () => packTree(tree));
time('unpackTree (lazy)', () => unpackTree(packed, { lazyDescriptions: true }));
console.log(`\n${files.length} files, ${megabytes.toFixed(1)} MB, ${nodes.length} nodes`);
