import { describe, test, expect } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { build } from 'vite';
import { BEACON_SRC, readBeaconToken, cloudflareBeaconPlugin } from '../scripts/cloudflare-beacon.mjs';

const ROOT = join(import.meta.dir, '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

async function builtIndexHtml(token: string | undefined): Promise<string> {
  const result = await build({
    root: ROOT,
    logLevel: 'silent',
    configFile: false,
    plugins: [cloudflareBeaconPlugin({ token })],
    build: { write: false, rollupOptions: { input: join(ROOT, 'index.html') } },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(r => ('output' in r ? r.output : []));
  const html = outputs.find(o => o.fileName === 'index.html');
  if (!html || html.type !== 'asset') throw new Error('index.html not emitted');
  return String(html.source);
}

describe('readBeaconToken', () => {
  test('unset or blank means no beacon', () => {
    expect(readBeaconToken(undefined)).toBeUndefined();
    expect(readBeaconToken('')).toBeUndefined();
    expect(readBeaconToken('  \n')).toBeUndefined();
  });

  test('accepts a plain token and trims it', () => {
    expect(readBeaconToken(' 0123456789abcdef0123456789abcdef\n')).toBe('0123456789abcdef0123456789abcdef');
  });

  test('rejects anything that could break out of the attribute', () => {
    expect(() => readBeaconToken('abc"><script>alert(1)</script>')).toThrow();
    expect(() => readBeaconToken(`<script defer src="${BEACON_SRC}"></script>`)).toThrow();
  });
});

describe('cloudflareBeaconPlugin', () => {
  test('is build-only, so the dev server never loads the beacon', () => {
    expect(cloudflareBeaconPlugin({ token: '0123456789abcdef' }).apply).toBe('build');
  });

  test('a build with a token puts the beacon just before </body>', async () => {
    const html = await builtIndexHtml('0123456789abcdef0123456789abcdef');
    expect(html).toContain(BEACON_SRC);
    // Vite writes the JSON with &quot; entities; the browser decodes them back.
    const attr = html.match(/data-cf-beacon="([^"]*)"/)?.[1]?.replaceAll('&quot;', '"');
    expect(JSON.parse(attr ?? 'null')).toEqual({ token: '0123456789abcdef0123456789abcdef' });
    expect(html.indexOf(BEACON_SRC)).toBeGreaterThan(html.indexOf('<div id="root">'));
  }, 60_000);

  test('a build without a token has no beacon', async () => {
    expect(await builtIndexHtml(undefined)).not.toContain('cloudflareinsights');
  }, 60_000);
});

describe('analytics stays out of the app and out of non-Pages builds', () => {
  test('nothing under src/ or index.html references the beacon', () => {
    const files = [...walk(join(ROOT, 'src')), join(ROOT, 'index.html')];
    const offenders = files.filter(p => /cloudflareinsights|cf-beacon/i.test(readFileSync(p, 'utf-8')));
    expect(offenders.map(p => relative(ROOT, p))).toEqual([]);
  });

  test('only the GitHub Pages deploy workflow sets CF_BEACON_TOKEN', () => {
    const dir = join(ROOT, '.github/workflows');
    const setters = readdirSync(dir).filter(n => /CF_BEACON_TOKEN\s*:/.test(readFileSync(join(dir, n), 'utf-8')));
    expect(setters).toEqual(['deploy.yml']);
    expect(readFileSync(join(dir, 'deploy.yml'), 'utf-8')).toContain('actions/deploy-pages');
  });
});
