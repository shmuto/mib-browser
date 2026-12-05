import { describe, test, expect, afterEach } from 'bun:test';
import { packTree } from '../src/lib/tree-codec';
import type { RebuildRequest, RebuildResponse } from '../src/workers/rebuild.worker';
import type { StoredMibData } from '../src/types/mib';

class FakeWorker {
  listeners = new Set<(event: MessageEvent<RebuildResponse>) => void>();
  posted: RebuildRequest[] = [];
  onerror: ((ev: Event) => void) | null = null;

  addEventListener(type: string, listener: (event: MessageEvent<RebuildResponse>) => void) {
    if (type === 'message') this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<RebuildResponse>) => void) {
    if (type === 'message') this.listeners.delete(listener);
  }

  postMessage(data: RebuildRequest) {
    this.posted.push(data);
  }

  emit(data: RebuildResponse) {
    for (const listener of Array.from(this.listeners)) {
      listener({ data } as MessageEvent<RebuildResponse>);
    }
  }

  terminate() {
    this.listeners.clear();
  }
}

const originalWorker = globalThis.Worker;

afterEach(() => {
  globalThis.Worker = originalWorker;
});

function makeMib(id: string, content: string): StoredMibData {
  return {
    id,
    fileName: `${id}.txt`,
    content,
    nodeCount: 0,
    uploadedAt: 1,
    lastAccessedAt: 1,
    size: content.length,
    mibName: 'TEST-MIB',
  };
}

describe('rebuild-client cache invalidation', () => {
  test('does not let an in-flight rebuild result resurrect an invalidated id', async () => {
    const fake = new FakeWorker();
    globalThis.Worker = class {
      constructor() {
        return fake as unknown as Worker;
      }
    } as unknown as typeof Worker;

    const { requestRebuild, invalidateCachedMibs } = await import('../src/lib/rebuild-client');

    const mibV1 = makeMib('mib-1', 'v1 content');
    const req1Promise = requestRebuild([mibV1], () => {});
    expect(fake.posted).toHaveLength(1);
    const req1Id = fake.posted[0].requestId;
    expect(fake.posted[0].input.mibs[0].content).toBe('v1 content');

    // Re-upload the same id while request #1 is still in flight
    invalidateCachedMibs(['mib-1']);

    // Request #1 finishes and reports that the worker cached 'mib-1' (stale v1)
    fake.emit({
      type: 'result',
      requestId: req1Id,
      ok: true,
      packedTree: packTree([]),
      files: [],
      errorFiles: [],
      cachedIds: ['mib-1'],
    });
    fake.emit({ type: 'persisted', requestId: req1Id });
    await req1Promise;

    // Request #2 must still send v2 content instead of trusting the stale cache entry
    const mibV2 = makeMib('mib-1', 'v2 content');
    const req2Promise = requestRebuild([mibV2], () => {});
    expect(fake.posted).toHaveLength(2);
    const req2Id = fake.posted[1].requestId;
    expect(fake.posted[1].input.mibs[0].content).toBe('v2 content');

    // Once request #2 completes without further invalidation, 'mib-1' is cached again
    fake.emit({
      type: 'result',
      requestId: req2Id,
      ok: true,
      packedTree: packTree([]),
      files: [],
      errorFiles: [],
      cachedIds: ['mib-1'],
    });
    fake.emit({ type: 'persisted', requestId: req2Id });
    await req2Promise;

    const req3Promise = requestRebuild([mibV2], () => {});
    expect(fake.posted).toHaveLength(3);
    const req3Id = fake.posted[2].requestId;
    expect(fake.posted[2].input.mibs[0].content).toBeUndefined();

    fake.emit({
      type: 'result',
      requestId: req3Id,
      ok: true,
      packedTree: packTree([]),
      files: [],
      errorFiles: [],
      cachedIds: ['mib-1'],
    });
    fake.emit({ type: 'persisted', requestId: req3Id });
    await req3Promise;
  });

  test('loads raw content lazily only for uncached ids and terminates worker on clearRebuildCache', async () => {
    const workers: FakeWorker[] = [];
    let terminatedCount = 0;
    globalThis.Worker = class {
      constructor() {
        const fw = new FakeWorker();
        const origTerminate = fw.terminate.bind(fw);
        fw.terminate = () => {
          terminatedCount++;
          origTerminate();
        };
        workers.push(fw);
        return fw as unknown as Worker;
      }
    } as unknown as typeof Worker;

    const { requestRebuild, clearRebuildCache } = await import('../src/lib/rebuild-client');
    // Start cleanly with no prior worker from earlier tests
    clearRebuildCache();
    terminatedCount = 0;
    workers.length = 0;

    const meta1 = { id: 'lazy-1', fileName: 'lazy-1.txt', nodeCount: 0, uploadedAt: 1, lastAccessedAt: 1, size: 10, mibName: 'LAZY-1' };
    const meta2 = { id: 'lazy-2', fileName: 'lazy-2.txt', nodeCount: 0, uploadedAt: 1, lastAccessedAt: 1, size: 10, mibName: 'LAZY-2' };
    const loadedBatches: string[][] = [];
    const loadContents = async (ids: string[]) => {
      loadedBatches.push(ids);
      return new Map(ids.map(id => [id, `content-for-${id}`]));
    };

    // First rebuild: only lazy-1 exists, so lazy-1 is fetched
    const p1 = requestRebuild([meta1], () => {}, loadContents);
    await Promise.resolve();
    expect(loadedBatches).toEqual([['lazy-1']]);
    const w1 = workers[0];
    expect(w1.posted).toHaveLength(1);
    expect(w1.posted[0].input.mibs[0].content).toBe('content-for-lazy-1');

    w1.emit({
      type: 'result',
      requestId: w1.posted[0].requestId,
      ok: true,
      packedTree: packTree([]),
      files: [],
      errorFiles: [],
      cachedIds: ['lazy-1'],
    });
    w1.emit({ type: 'persisted', requestId: w1.posted[0].requestId });
    await p1;

    // Second rebuild adds lazy-2: only lazy-2 should be fetched from storage
    const p2 = requestRebuild([meta1, meta2], () => {}, loadContents);
    await Promise.resolve();
    expect(loadedBatches).toEqual([['lazy-1'], ['lazy-2']]);
    expect(w1.posted).toHaveLength(2);
    expect(w1.posted[1].input.mibs[0].content).toBeUndefined();
    expect(w1.posted[1].input.mibs[1].content).toBe('content-for-lazy-2');

    w1.emit({
      type: 'result',
      requestId: w1.posted[1].requestId,
      ok: true,
      packedTree: packTree([]),
      files: [],
      errorFiles: [],
      cachedIds: ['lazy-1', 'lazy-2'],
    });
    w1.emit({ type: 'persisted', requestId: w1.posted[1].requestId });
    await p2;

    // Clearing the cache terminates the worker so its heap is freed
    clearRebuildCache();
    expect(terminatedCount).toBe(1);
  });
});
