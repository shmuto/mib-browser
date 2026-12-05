/**
 * Architecture rules that used to live only as prose in docs/. Each test here
 * replaces a sentence that an agent or a reviewer had to remember; if one of
 * these fails, the rule was broken, not the test.
 */

import { describe, test, expect } from 'bun:test';
import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join, relative } from 'path';
import { parseMibModule, flattenTree } from '../src/lib/mib-parser';
import { MibTreeBuilder } from '../src/lib/mib-tree-builder';

const ROOT = join(import.meta.dir, '..');
const SRC = join(ROOT, 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sourceFiles = walk(SRC).filter(p => /\.(ts|tsx)$/.test(p));
const rel = (p: string) => relative(ROOT, p).split('\\').join('/');
const read = (p: string) => readFileSync(p, 'utf-8');
// Strip line and block comments so a rule mentioned in a comment is not a hit.
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles.filter(p => pattern.test(code(p))).map(rel).sort();
}

describe('module boundaries', () => {
  test('only src/lib/indexeddb.ts touches IndexedDB', () => {
    expect(filesMatching(/\bindexedDB\b|\bIDBDatabase\b|\bIDBObjectStore\b/)).toEqual(['src/lib/indexeddb.ts']);
  });

  test('localStorage goes through readSetting/writeSetting (indexeddb.ts keeps only the legacy migration)', () => {
    expect(filesMatching(/\blocalStorage\b/)).toEqual(['src/lib/indexeddb.ts', 'src/lib/storage.ts']);
  });

  test('`?reset=true` is the only query parameter the app reads', () => {
    expect(filesMatching(/\bURLSearchParams\b|location\.search/)).toEqual(['src/hooks/useMibStorage.ts']);
    const params = [...code(join(SRC, 'hooks/useMibStorage.ts')).matchAll(/urlParams\.(?:get|has)\('([^']+)'\)/g)].map(m => m[1]);
    expect(new Set(params)).toEqual(new Set(['reset']));
  });

  test('no MIB data leaves the browser: the only network call is the bundled license file', () => {
    expect(filesMatching(/\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/)).toEqual([]);
    const fetches = sourceFiles.flatMap(p => [...code(p).matchAll(/\bfetch\(([^,)]*)/g)].map(m => `${rel(p)}: ${m[1].trim()}`));
    expect(fetches).toEqual(['src/components/LicensesModal.tsx: `${import.meta.env.BASE_URL}third-party-licenses.json`']);
  });

  test('src/lib stays free of React so it runs in the worker and under bun test', () => {
    const libFiles = sourceFiles.filter(p => rel(p).startsWith('src/lib/'));
    const offenders = libFiles.filter(p => /from ['"]react(?:-dom)?['"]/.test(code(p))).map(rel);
    expect(offenders).toEqual([]);
  });

  test('the worker and its client exchange only typed messages', () => {
    for (const file of ['src/workers/rebuild.worker.ts', 'src/lib/rebuild-client.ts']) {
      const posts = code(join(ROOT, file)).match(/postMessage\(/g) ?? [];
      const typed = code(join(ROOT, file)).match(/satisfies Rebuild(?:Request|Response)/g) ?? [];
      expect({ file, untyped: posts.length - typed.length }).toEqual({ file, untyped: 0 });
    }
  });
});

describe('virtualized tree rows', () => {
  test('ROW_HEIGHT matches the Tailwind height class on the row', () => {
    const source = read(join(SRC, 'components/TreeNode.tsx'));
    const px = Number(source.match(/export const ROW_HEIGHT = (\d+);/)?.[1]);
    const cls = source.match(/const ROW_HEIGHT_CLASS = 'h-(\d+)';/)?.[1];
    expect(cls).toBeDefined();
    // Tailwind's spacing scale: h-N is N × 0.25rem = N × 4px.
    expect(Number(cls) * 4).toBe(px);
    // The row must use the constant, not a hard-coded height class.
    expect(source).toContain('${ROW_HEIGHT_CLASS}');
    expect(source.replace("'h-" + cls + "'", '')).not.toMatch(/\bh-\d+\b/);
  });
});

describe('parser', () => {
  test('keyword guards are case-insensitive (no indexOf/includes on an upper-case MIB keyword)', () => {
    const offenders = sourceFiles
      .filter(p => rel(p).startsWith('src/lib/'))
      .flatMap(p => [...code(p).matchAll(/\.(?:indexOf|includes|startsWith)\(\s*['"]([A-Z][A-Z-]{2,})['"]/g)].map(m => `${rel(p)}: ${m[1]}`));
    expect(offenders).toEqual([]);
  });
});

describe('packed tree format', () => {
  test('per-node string fields are string-table id columns, not per-node strings or side lists', () => {
    const types = read(join(SRC, 'types/mib.ts'));
    const nodeBody = types.slice(types.indexOf('export interface MibNode'));
    const stringFields = [...nodeBody.slice(0, nodeBody.indexOf('\n}')).matchAll(/^\s+(\w+)\??:\s*string\s*;/gm)]
      .map(m => m[1])
      // oid and name are unique per node; descriptions are stored in chunks
      .filter(f => !['oid', 'name', 'description'].includes(f));
    const codec = read(join(SRC, 'lib/tree-codec.ts'));
    const packed = codec.slice(codec.indexOf('export interface PackedMibTree'));
    const packedBody = packed.slice(0, packed.indexOf('\n}'));
    const missing = stringFields.filter(f => !new RegExp(`\\b${f}Id\\??:\\s*Uint32Array`).test(packedBody));
    expect(missing).toEqual([]);
  });
});

describe('test fixtures', () => {
  test('every fixture in test-data/mibs is asserted on in tests/fixtures.test.ts', () => {
    const fixtures = readdirSync(join(ROOT, 'test-data/mibs')).filter(n => n.endsWith('.txt'));
    const tests = read(join(ROOT, 'tests/fixtures.test.ts'));
    // A fixture counts as covered if the tests name the file, its module, or
    // one of the objects it defines.
    const unasserted = fixtures.filter(name => {
      const parsed = parseMibModule(read(join(ROOT, 'test-data/mibs', name)), name);
      const names = [name, parsed.moduleName, ...parsed.objects.map(o => o.name)];
      return !names.some(n => n && ["'", '"', '`'].some(q => tests.includes(q + n + q)));
    });
    expect(unasserted).toEqual([]);
  });

  test('the fixture tree never holds two nodes with the same OID', () => {
    const dir = join(ROOT, 'test-data/mibs');
    const files = readdirSync(dir).filter(n => n.endsWith('.txt') && n !== 'TEST-MISSING-DEP-MIB.txt');
    const tree = new MibTreeBuilder().buildTree(files.map(n => parseMibModule(read(join(dir, n)), n)));
    const seen = new Map<string, number>();
    for (const n of flattenTree(tree)) seen.set(n.oid, (seen.get(n.oid) ?? 0) + 1);
    expect([...seen].filter(([, c]) => c > 1).map(([oid]) => oid)).toEqual([]);
  });
});

describe('agent-facing prose cannot drift from the code', () => {
  const docs = [
    ...['CLAUDE.md', 'AGENTS.md'].map(n => join(ROOT, n)).filter(existsSync),
    ...(existsSync(join(ROOT, 'docs')) ? walk(join(ROOT, 'docs')).filter(p => p.endsWith('.md')) : []),
  ];
  const allSource = sourceFiles.map(read).join('\n') + walk(join(ROOT, 'tests')).map(read).join('\n');

  test.each(docs.map(p => [rel(p), p]))('%s names only paths and functions that exist', (_name, path) => {
    const text = read(path as string);
    const spans = [...text.matchAll(/`([^`\n]+)`/g)].map(m => m[1]);
    const missingPaths = spans
      .filter(s => /^(src|tests|test-data|scripts|public)\/[\w./-]+$/.test(s))
      .filter(s => !existsSync(join(ROOT, s)));
    const missingFns = spans
      .map(s => s.match(/^([A-Za-z_$][\w$]*)\(\)$/)?.[1])
      .filter((s): s is string => !!s)
      .filter(fn => !new RegExp(`\\b${fn}\\b`).test(allSource));
    expect({ missingPaths, missingFns }).toEqual({ missingPaths: [], missingFns: [] });
  });
});
