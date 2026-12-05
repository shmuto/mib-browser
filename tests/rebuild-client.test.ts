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
});
