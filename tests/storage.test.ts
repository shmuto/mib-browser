import { describe, test, expect } from 'bun:test';
import { estimateValueByteSize, formatFileSize, sanitizeFileName } from '../src/lib/storage';
import { getStorageInfo } from '../src/lib/indexeddb';
import { estimateMergedTreeSize, packTree } from '../src/lib/tree-codec';
import type { MibNode, StoredMibData } from '../src/types/mib';

describe('formatFileSize', () => {
  test.each([
    [0, '0 Bytes'],
    [512, '512 Bytes'],
    [1024, '1 KB'],
    [1536, '1.5 KB'],
    [1024 * 1024, '1 MB'],
    [1024 * 1024 * 1024, '1 GB'],
  ])('formats %p as %p', (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });

  // Regression: the unit index was taken straight from a logarithm, so a size
  // below one byte indexed off the front of the unit list and a size past the
  // last unit off the end - both rendered as "undefined"
  test('never renders a size as "undefined"', () => {
    for (const bytes of [0.5, 1024 ** 4, 1024 ** 5, Number.MAX_SAFE_INTEGER, -1, NaN]) {
      expect(formatFileSize(bytes)).not.toContain('undefined');
    }
  });

  test('a terabyte reads as TB', () => {
    expect(formatFileSize(1024 ** 4)).toBe('1 TB');
  });
});

describe('sanitizeFileName', () => {
  test('strips path separators and traversal', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('__etc_passwd');
  });

  test('falls back to a name when nothing survives', () => {
    expect(sanitizeFileName('..')).toBe('unnamed');
    expect(sanitizeFileName('')).toBe('unnamed');
  });

  test('keeps an ordinary MIB file name intact', () => {
    expect(sanitizeFileName('IF-MIB.txt')).toBe('IF-MIB.txt');
  });

  test('caps the length', () => {
    expect(sanitizeFileName('a'.repeat(400) + '.txt').length).toBeLessThanOrEqual(255);
  });
});

describe('estimateValueByteSize', () => {
  test('matches UTF-8 byte lengths for ASCII, multibyte characters, and surrogate pairs', () => {
    expect(estimateValueByteSize('')).toBe(0);
    expect(estimateValueByteSize('hello')).toBe(5);
    expect(estimateValueByteSize('あいう')).toBe(9);
    expect(estimateValueByteSize('🚀')).toBe(4);
  });

  test('uses byteLength for TypedArrays and ArrayBuffers', () => {
    const int32 = new Int32Array(100);
    const buf = new ArrayBuffer(64);
    expect(estimateValueByteSize(int32)).toBe(400);
    expect(estimateValueByteSize(buf)).toBe(64);
  });

  test('sums nested objects and arrays and ignores undefined properties', () => {
    const size = estimateValueByteSize({
      a: 'abc',     // key 1 + value 3 = 4
      b: 42,        // key 1 + value 8 = 9
      c: true,      // key 1 + value 1 = 2
      d: undefined, // skipped
      e: ['xy', 1], // key 1 + 2 + 8 = 11
    });
    expect(size).toBe(26);
  });

  test('handles circular references without infinite recursion', () => {
    const obj: Record<string, unknown> = { name: 'loop' };
    obj.self = obj;
    expect(estimateValueByteSize(obj)).toBe('name'.length + 'loop'.length + 'self'.length);
  });
});

describe('estimateMergedTreeSize', () => {
  test('counts packed tree strings, typed arrays, and textual conventions', () => {
    const node: MibNode = {
      oid: '1.3.6.1',
      name: 'internet',
      parent: null,
      type: 'OBJECT IDENTIFIER',
      syntax: '',
      access: '',
      status: 'current',
      description: 'Internet root node',
      children: [],
      mibName: 'SNMPv2-SMI',
      fileName: 'SNMPv2-SMI.txt',
    };
    const packed = packTree([node]);
    const withoutTc = estimateMergedTreeSize(packed, []);
    const withTc = estimateMergedTreeSize(packed, [
      { name: 'DisplayString', syntax: 'OCTET STRING', description: 'NVT ASCII string' },
    ]);

    expect(withoutTc).toBeGreaterThan(7 * 4); // 7 typed arrays of 1 element (4 bytes each)
    expect(withTc).toBeGreaterThan(withoutTc);
  });
});

describe('getStorageInfo', () => {
  const originalNavigator = globalThis.navigator;

  const withNavigator = async (value: unknown, run: () => Promise<void>) => {
    Object.defineProperty(globalThis, 'navigator', { value, writable: true, configurable: true });
    try {
      await run();
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        writable: true,
        configurable: true,
      });
    }
  };

  const mib = (contentLength: number): StoredMibData => ({
    id: `${contentLength}`,
    fileName: `${contentLength}.txt`,
    content: 'x'.repeat(contentLength),
    nodeCount: 0,
    uploadedAt: 0,
    lastAccessedAt: 0,
    size: contentLength,
  });

  test('reports only this app’s MIBs and merged tree, ignoring origin-wide browser usage', async () => {
    const mibs = [mib(1000), mib(2000)];
    const treeBytes = 5000;
    const expectedUsed = estimateValueByteSize(mibs) + treeBytes;

    await withNavigator(
      { storage: { estimate: async () => ({ usage: 9_000_000, quota: 100_000_000 }) } },
      async () => {
        const info = await getStorageInfo(mibs, treeBytes);
        expect(info.used).toBe(expectedUsed);
        expect(info.available).toBe(100_000_000 - expectedUsed);
        expect(info.percentage).toBeCloseTo((expectedUsed / 100_000_000) * 100, 5);
      }
    );
  });

  test('reports 0 bytes when this app has no data, even if the origin has other storage', async () => {
    await withNavigator(
      { storage: { estimate: async () => ({ usage: 12_345_678, quota: 100_000_000 }) } },
      async () => {
        const info = await getStorageInfo([], 0);
        expect(info.used).toBe(0);
        expect(info.available).toBe(100_000_000);
        expect(info.percentage).toBe(0);
      }
    );
  });

  test('uses default quota when storage.estimate is unavailable or throws', async () => {
    const mibs = [mib(1500)];
    const expectedUsed = estimateValueByteSize(mibs);
    const defaultQuota = 50 * 1024 * 1024;

    await withNavigator({}, async () => {
      const info = await getStorageInfo(mibs, 0);
      expect(info.used).toBe(expectedUsed);
      expect(info.available).toBe(defaultQuota - expectedUsed);
    });

    await withNavigator(
      { storage: { estimate: async () => { throw new Error('denied'); } } },
      async () => {
        const info = await getStorageInfo(mibs, 0);
        expect(info.used).toBe(expectedUsed);
        expect(info.available).toBe(defaultQuota - expectedUsed);
      }
    );
  });

  test('never reports negative available space or percentage above 100', async () => {
    await withNavigator(
      { storage: { estimate: async () => ({ usage: 999_999, quota: 100 }) } },
      async () => {
        const info = await getStorageInfo([mib(500)], 200);
        expect(info.available).toBe(0);
        expect(info.percentage).toBe(100);
      }
    );
  });

  test('includes stored file size when given metadata-only records without content', async () => {
    const meta = {
      id: 'meta-1',
      fileName: 'meta-1.txt',
      nodeCount: 10,
      uploadedAt: 1,
      lastAccessedAt: 1,
      size: 4096,
    };
    const expectedUsed = estimateValueByteSize([meta]) + meta.size + 1000;

    await withNavigator(
      { storage: { estimate: async () => ({ usage: 9_000_000, quota: 100_000_000 }) } },
      async () => {
        const info = await getStorageInfo([meta], 1000);
        expect(info.used).toBe(expectedUsed);
      }
    );
  });
});
