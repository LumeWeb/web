/**
 * The production composition-root binding: wires the `SessionCoordinator` to
 * the real Sia transport and worker-mode MSE, without rewriting
 * `RangedReader`/`LruChunkCache` or the worker's `MseAppendPipe`
 * internals.
 *
 * The three exported bindings under test:
 *
 * - `createSiaByteSourceFactory(sdk, opts)` — a `ByteSourceFactory` that
 *   resolves a SOURCE `src` locator — a pinned object key or a `sia://`
 *   share URL — into a `SiaByteSource` sharing one budget/cache across loads.
 * - `createWorkerMseSinkFactory(deps)` — per-load `AppendSink` that adapts
 *   the worker MediaSource through `MseAdapter`/`MseAppendPipe`.
 * - `createSiaWorkerComposition(deps)` — the composition-root binding that
 *   injects both into `createSessionCoordinator` and stays protocol-compatible
 *   with the existing worker (`ATTACH_OK.mode`, `SOURCE_OK.info`,
 *   `HELLO_OK.features.workerMse`, CHUNK posting when no MSE is supplied).
 *
 * Scope: composition tests inject a fake ready `LoadPipeline` so no real
 * inspection runs. The real Sia transport factory is still exercised (locator
 * resolution, SDK wiring, shared window cache); the fake transport only slices
 * bytes and asserts nothing about media validity.
 */

import { describe, expect, it, vi } from 'vitest';
import type { AppMetadata } from '@siafoundation/sia-storage';
import { encryptToWorker } from '../app-key-handshake.ts';
import {
  MainToWorkerMessageType,
  type WorkerConfig,
  type WorkerToMainMessage,
  WorkerToMainMessageType,
} from '../protocol.ts';
import { LruChunkCache, type SiaObjectLike } from '../ranged-reader.ts';
import { createSiaWorkerComposition } from '../session/sia-composition.ts';
import {
  createSessionHandshake,
  defaultSupportsWorkerMse,
  type SessionCoordinator,
} from '../session/session-coordinator.ts';
import { createWorkerMseRoot } from '../session/worker-mse-root.ts';
import { createWorkerMseSinkFactory } from '../sink/mse-adapter.ts';
import type { ByteSource } from '../transport/byte-source.ts';
import type { SiaByteSourceSdk } from '../transport/sia-byte-source.ts';
import { createSiaByteSourceFactory } from '../transport/sia-byte-source.ts';
import {
  concatBytes,
  containsInOrder,
  FakeLoadPipeline,
  FakeMediaPlayback,
  fakeObject,
  fakeSiaSdk,
  flush,
  permissiveCapabilities,
  readyLoadResult,
  shareSrc,
} from './fixtures/fmp4-fixture.ts';

// ---- MSE harness (same fakes as append-sink.spec.ts) -------------------------

class FakeSourceBuffer extends EventTarget {
  abortCalls = 0;
  appended: Uint8Array[] = [];
  eventLog: string[] = [];
  ranges: [number, number][] = [];
  removed: [number, number][] = [];
  updating = false;
  get buffered(): unknown {
    return {
      end: (index: number) => this.ranges[index][1],
      length: this.ranges.length,
      start: (index: number) => this.ranges[index][0],
    };
  }

  abort(): void {
    this.abortCalls += 1;
    this.eventLog.push('abort');
    if (this.updating) {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    }
  }

  appendBuffer(data: BufferSource): void {
    if (this.updating) throw new DOMException('updating', 'InvalidStateError');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.appended.push(bytes);
      this.eventLog.push(`append:${bytes[0]}`);
      this.dispatchEvent(new Event('updateend'));
    });
  }
}

class FakeMediaSource extends EventTarget {
  endOfStreamCalls = 0;
  handle = {} as MediaSourceHandle;
  readyState: unknown = 'open';
  sourceBuffers: FakeSourceBuffer[] = [];
  addSourceBuffer(_mime: string): FakeSourceBuffer {
    const sourceBuffer = new FakeSourceBuffer();
    this.sourceBuffers.push(sourceBuffer);
    return sourceBuffer;
  }
  endOfStream(): void {
    this.endOfStreamCalls += 1;
    this.readyState = 'ended';
  }
  removeSourceBuffer(sourceBuffer: FakeSourceBuffer): void {
    const index = this.sourceBuffers.indexOf(sourceBuffer);
    if (index >= 0) this.sourceBuffers.splice(index, 1);
  }
}

/** Minimal HELLO `WorkerConfig` connection identity for preference tests. */
function appMetadata(): AppMetadata {
  return { appId: 'app', callbackUrl: '', description: '', logoUrl: '', name: 'app', serviceUrl: 'https://app.example' };
}

/** SDK whose `object()` rejects (network failure) while `download` slices payload. */
function rejectingObjectSdk(payload: Uint8Array): SiaByteSourceSdk {
  return {
    download: (_object: SiaObjectLike, dl?: { length?: number; offset?: number }) => {
      const start = dl?.offset ?? 0;
      const end = Math.min(start + (dl?.length ?? payload.length - start), payload.length);
      return new ReadableStream<Uint8Array>({
        start: (controller) => {
          const size = Math.max(0, end - start);
          if (size > 0) controller.enqueue(payload.slice(start, end));
          controller.close();
        },
      });
    },
    object: () => Promise.reject(new Error('boom')),
  };
}

// ---- tests -------------------------------------------------------------------

describe('createSiaByteSourceFactory (real Sia transport)', () => {
  it('resolves a plain object key into a SiaByteSource serving exact ranges', async () => {
    const payload = new Uint8Array(8192).map((_, i) => i % 251);
    const { objectKeys, sdk } = fakeSiaSdk(payload);
    const factory = createSiaByteSourceFactory(sdk);

    const source = await factory('pin-key');
    expect(objectKeys).toEqual(['pin-key']);

    const chunks: Uint8Array[] = [];
    for await (const chunk of source.read({ length: 1024, offset: 100 }, { loadGeneration: 1 })) {
      chunks.push(chunk);
    }
    const delivered = concatBytes(chunks);
    expect(delivered.byteLength).toBe(1024);
    expect(delivered).toEqual(payload.slice(100, 1124));
  });

  it('resolves an explicit shared bare key through the shared SDK route', async () => {
    const payload = new Uint8Array(1024).fill(3);
    const calls: string[] = [];
    const object = { size: payload.byteLength } as unknown as SiaObjectLike;
    const sdk = {
      download: () => new ReadableStream<Uint8Array>(),
      object: (key: string) => {
        calls.push(`app:${key}`);
        return Promise.resolve(object);
      },
      objectFromSharedKey: (key: string) => {
        calls.push(`shared:${key}`);
        return Promise.resolve(object);
      },
    } as unknown as SiaByteSourceSdk;
    const factory = createSiaByteSourceFactory(sdk);
    await factory('shared-object-key', undefined, 'shared');
    expect(calls).toEqual(['shared:shared-object-key']);
  });

  it('resolves a sia:// share URL through sdk.objectFromShareUrl(fetchForm)', async () => {
    const payload = new Uint8Array(4096).fill(7);
    const { objectKeys, sdk, shareForms } = fakeSiaSdk(payload, { shared: true });
    const factory = createSiaByteSourceFactory(sdk);

    const source = await factory(shareSrc());
    // A share src is NOT an object key; resolution goes through
    // objectFromShareUrl with the sia://-normalized fetchForm (never the
    // https original).
    expect(objectKeys).toEqual([]);
    expect(shareForms).toEqual([shareSrc().replace('https://', 'sia://')]);

    const chunks: Uint8Array[] = [];
    for await (const chunk of source.read({ length: 512, offset: 0 }, { loadGeneration: 1 })) {
      chunks.push(chunk);
    }
    expect(concatBytes(chunks).byteLength).toBe(512);
  });

  it('propagates a rejected object resolution as a rejected factory promise', async () => {
    const payload = new Uint8Array(1024);
    const factory = createSiaByteSourceFactory(rejectingObjectSdk(payload));

    await expect(factory('broken-key')).rejects.toThrow('boom');
  });

  it('shares one exact-window cache across the sources it creates', async () => {
    const payload = new Uint8Array(2048).map((_, i) => i % 251);
    const { downloads, sdk } = fakeSiaSdk(payload);
    const factory = createSiaByteSourceFactory(sdk);

    const first = await factory('a');
    const second = await factory('b');
    // Same range read through two sources; the shared cache replays the second
    // delivery, so only ONE SDK download actually opens for the window.
    const drain = async (source: ByteSource): Promise<number> => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of source.read({ length: 512, offset: 0 }, { loadGeneration: 1 })) {
        chunks.push(chunk);
      }
      return concatBytes(chunks).byteLength;
    };
    await drain(first);
    const secondLength = await drain(second);
    expect(secondLength).toBe(512);
    // The second read re-served bytes from the shared cache, not the SDK.
    expect(downloads.filter((offset) => offset === 0)).toHaveLength(1);
  });


});

describe('createWorkerMseSinkFactory (worker MSE sink)', () => {
  it('returns a fresh per-load AppendSink adapting MseAppendPipe', async () => {
    const fakeMediaSource = new FakeMediaSource();
    const fakeSourceBuffer = new FakeSourceBuffer();
    const playhead = 0;

    const makeSink = createWorkerMseSinkFactory({
      backBufferSeconds: 30,
      getMediaSource: () => fakeMediaSource as unknown as MediaSource,
      getPlayheadSeconds: () => playhead,
      getSourceBuffer: () => fakeSourceBuffer as unknown as SourceBuffer,
      onError: () => undefined,
    });

    const first = makeSink();
    const second = makeSink();
    expect(first).not.toBe(second);

    first.append({ bytes: new Uint8Array(16).fill(1), kind: 'init' });
    first.append({ bytes: new Uint8Array(16).fill(2), kind: 'media' });
    await flush();

    expect(fakeSourceBuffer.appended.map((a) => a[0])).toEqual([1, 2]);
  });

  it('forwards resetParser and requestEndOfStream load-generation scoping to the pipe', async () => {
    const fakeMediaSource = new FakeMediaSource();
    const fakeSourceBuffer = new FakeSourceBuffer();

    const sink = createWorkerMseSinkFactory({
      backBufferSeconds: 30,
      getMediaSource: () => fakeMediaSource as unknown as MediaSource,
      getPlayheadSeconds: () => 0,
      getSourceBuffer: () => fakeSourceBuffer as unknown as SourceBuffer,
      onError: () => undefined,
    })();

    sink.append({ bytes: new Uint8Array(16).fill(1), kind: 'media' });
    sink.resetParser(1);
    sink.append({ bytes: new Uint8Array(16).fill(2), kind: 'media' });
    sink.requestEndOfStream(1);
    await flush();

    expect(fakeSourceBuffer.appended.map((a) => a[0])).toEqual([2]);
    expect(fakeSourceBuffer.eventLog).toContain('abort');
    expect(fakeMediaSource.endOfStreamCalls).toBe(1);
  });
});

describe('createSiaWorkerComposition (composition root)', () => {
  it('wires the real Sia transport and worker MSE into a SessionCoordinator', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1), { shared: true });
    const fakeMediaSource = new FakeMediaSource();
    const fakeSourceBuffer = new FakeSourceBuffer();
    const messages: WorkerToMainMessage[] = [];
    const pipeline = new FakeLoadPipeline();

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: pipeline,
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => true,
      workerMse: {
        backBufferSeconds: 30,
        getMediaSource: () => fakeMediaSource as unknown as MediaSource,
        getPlayheadSeconds: () => 0,
        getSourceBuffer: () => fakeSourceBuffer as unknown as SourceBuffer,
        onError: () => undefined,
      },
    });

    // SessionCoordinator surface is protocol-compatible.
    const coordinatorInterface: SessionCoordinator = coordinator;
    void coordinatorInterface;

    await coordinator.handleMessage({ requestId: 1, type: MainToWorkerMessageType.ATTACH });
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ATTACH_OK)).toMatchObject({ mode: 'worker', requestId: 1 });

    await coordinator.handleMessage({ preload: 'auto', requestId: 2, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    // The fake pipeline resolved the real SiaByteSource (never inspected) and
    // the load was accepted from its ready verdict.
    expect(pipeline.calls).toHaveLength(1);
    const ok = messages.find((m) => m.type === WorkerToMainMessageType.SOURCE_OK);
    expect(ok).toBeDefined();
    if (ok && ok.type === WorkerToMainMessageType.SOURCE_OK) {
      expect(ok.requestId).toBe(2);
      expect(ok.info.container).toBe('mp4');
      expect(ok.info.mode).toBe('worker');
      expect(ok.info.mime).toBe('video/mp4; codecs="avc1.640032,mp4a.40.2"');
      expect(ok.info.tracks).toEqual([
        { codec: 'avc1.640032', kind: 'video' },
        { codec: 'mp4a.40.2', kind: 'audio' },
      ]);
    }

    // Worker mode: no CHUNK is posted; the fake playback's marker units went to
    // the MSE sink in order.
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.CHUNK)).toEqual([]);
    const delivered = concatBytes(fakeSourceBuffer.appended);
    expect(containsInOrder(delivered, [0x11])).toBe(true);
    expect(containsInOrder(delivered, [0x22])).toBe(true);
    expect(containsInOrder(delivered, [0x33])).toBe(true);
  });

  it('posts CHUNK (protocol-compatible) when no worker MSE is supplied', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const messages: WorkerToMainMessage[] = [];

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => false,
    });

    await coordinator.handleMessage({ requestId: 1, type: MainToWorkerMessageType.ATTACH });
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ATTACH_OK)).toMatchObject({ mode: 'main' });

    await coordinator.handleMessage({ preload: 'auto', requestId: 2, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    const chunks = messages.filter((m) => m.type === WorkerToMainMessageType.CHUNK);
    expect(chunks.length).toBeGreaterThan(0);
    const delivered = concatBytes(chunks.map((c) => (c.type === WorkerToMainMessageType.CHUNK ? c.bytes : new Uint8Array(0))));
    expect(containsInOrder(delivered, [0x11])).toBe(true);
  });

  it('resolves a Sia share URL end to end through the composition root', async () => {
    const { objectKeys, sdk, shareForms } = fakeSiaSdk(new Uint8Array(2048).fill(1), { shared: true });
    const messages: WorkerToMainMessage[] = [];

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => false,
    });

    await coordinator.handleMessage({ preload: 'auto', requestId: 2, src: shareSrc(), type: MainToWorkerMessageType.SOURCE });
    await flush();

    expect(objectKeys).toEqual([]);
    expect(shareForms).toEqual([shareSrc().replace('https://', 'sia://')]);
    const ok = messages.find((m) => m.type === WorkerToMainMessageType.SOURCE_OK);
    expect(ok).toBeDefined();
    expect(ok?.type === WorkerToMainMessageType.SOURCE_OK && ok.info.container).toBe('mp4');
  });

  it('wires a workerMseRoot: worker mode, per-load HANDLE transfer, playhead reflection, no CHUNK', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const mediaSources: FakeMediaSource[] = [];
    const messages: WorkerToMainMessage[] = [];
    const root = createWorkerMseRoot({
      backBufferSeconds: 30,
      createMediaSource: () => {
        const mediaSource = new FakeMediaSource();
        mediaSources.push(mediaSource);
        return mediaSource as unknown as MediaSource;
      },
      post: (message) => messages.push(message),
    });

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => true,
      workerMseRoot: root,
    });

    await coordinator.handleMessage({ requestId: 1, type: MainToWorkerMessageType.ATTACH });
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ATTACH_OK)).toMatchObject({ mode: 'worker', requestId: 1 });

    await coordinator.handleMessage({ preload: 'auto', requestId: 2, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    // One worker MediaSource per accepted load, its handle transferred as HANDLE.
    expect(mediaSources).toHaveLength(1);
    const handle = messages.find((m) => m.type === WorkerToMainMessageType.HANDLE);
    expect(handle?.type === WorkerToMainMessageType.HANDLE && handle.requestId).toBe(2);
    expect(root.deps.getMediaSource()).toBe(mediaSources[0]);

    // Worker mode: the fake playback's units reached the MSE sink, never CHUNK.
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.CHUNK)).toEqual([]);
    const delivered = concatBytes(mediaSources[0].sourceBuffers[0].appended);
    expect(containsInOrder(delivered, [0x11])).toBe(true);
    expect(containsInOrder(delivered, [0x22])).toBe(true);
    expect(containsInOrder(delivered, [0x33])).toBe(true);

    // The validated playhead is reflected into the root's eviction boundary.
    await coordinator.handleMessage({ requestId: 2, time: 15, type: MainToWorkerMessageType.PLAYHEAD });
    expect(root.deps.getPlayheadSeconds()).toBe(15);
  });

  it('keeps the main-thread CHUNK fallback when worker MSE is unsupported even with a root', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const opened: FakeMediaSource[] = [];
    const messages: WorkerToMainMessage[] = [];
    const playback = new FakeMediaPlayback();
    const root = createWorkerMseRoot({
      backBufferSeconds: 30,
      createMediaSource: () => {
        const mediaSource = new FakeMediaSource();
        opened.push(mediaSource);
        return mediaSource as unknown as MediaSource;
      },
      post: (message) => messages.push(message),
    });

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: new FakeLoadPipeline([readyLoadResult(playback)]),
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => false,
      workerMseRoot: root,
    });

    await coordinator.handleMessage({ requestId: 1, type: MainToWorkerMessageType.ATTACH });
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ATTACH_OK)).toMatchObject({ mode: 'main' });

    await coordinator.handleMessage({ preload: 'auto', requestId: 2, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    // The root is never opened; the coordinator posts CHUNK as before.
    expect(opened).toHaveLength(0);
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.CHUNK).length).toBeGreaterThan(0);
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.HANDLE)).toEqual([]);

    // Main-mode completion posts one ENDED for the load's request id.
    playback.complete();
    await flush();
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ENDED)?.requestId).toBe(2);
  });

  it('honors a host main preference: CHUNK and no HANDLE even with a root on a capable runtime', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const opened: FakeMediaSource[] = [];
    const messages: WorkerToMainMessage[] = [];
    const playback = new FakeMediaPlayback();
    const root = createWorkerMseRoot({
      backBufferSeconds: 30,
      createMediaSource: () => {
        const mediaSource = new FakeMediaSource();
        opened.push(mediaSource);
        return mediaSource as unknown as MediaSource;
      },
      post: (message) => messages.push(message),
    });

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      loadPipeline: new FakeLoadPipeline([readyLoadResult(playback)]),
      post: (message) => messages.push(message),
      sdk,
      supportsWorkerMse: () => true,
      workerMseRoot: root,
    });

    await coordinator.handleMessage({
      config: { app: appMetadata(), indexerUrl: 'https://sia.storage', workerMse: 'main' },
      requestId: 1,
      type: MainToWorkerMessageType.HELLO,
    });
    await coordinator.handleMessage({ requestId: 2, type: MainToWorkerMessageType.ATTACH });
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ATTACH_OK)).toMatchObject({ mode: 'main' });

    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    // The host preference overrides the capable runtime: the root is never
    // opened (no worker MediaSource), no HANDLE transfer, CHUNK posts instead.
    expect(opened).toHaveLength(0);
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.HANDLE)).toEqual([]);
    expect(messages.filter((m) => m.type === WorkerToMainMessageType.CHUNK).length).toBeGreaterThan(0);
    expect(messages.find((m) => m.type === WorkerToMainMessageType.SOURCE_OK)).toMatchObject({ info: { mode: 'main' } });

    // Completion posts one ENDED for the accepted load.
    playback.complete();
    await flush();
    expect(messages.find((m) => m.type === WorkerToMainMessageType.ENDED)?.requestId).toBe(3);
  });
});

describe('createSiaWorkerComposition (lazy real-transport root binding)', () => {
  // A HELLO config whose app metadata matches the Sia `AppMetadata` shape.
  const WORKER_CONFIG: WorkerConfig = {
    app: {
      appId: 'app',
      callbackUrl: '',
      description: '',
      logoUrl: '',
      name: 'app',
      serviceUrl: 'https://app.example',
    },
    indexerUrl: 'https://indexer.example',
  };

  it.each(['app', 'sharing'] as const)(
    'reuses downloaded windows until the %s connection changes', async (keyType) => {
      for (const injected of [false, true]) {
        const cache = injected ? new LruChunkCache() : undefined;
        const downloads: string[] = [];
        const routes: string[] = [];
        const sdk: SiaByteSourceSdk = {
          download: (object, options) => {
            downloads.push(object.id());
            expect(options?.offset).toBe(0);
            expect(options?.length).toBe(4);
            return new ReadableStream<Uint8Array>({ start(controller) {
              controller.enqueue(new Uint8Array(4).fill(object.id() === 'a' ? 7 : 9));
              controller.close();
            } });
          },
          object: (key) => {
            routes.push(`app:${key}`);
            return Promise.resolve({ ...fakeObject(16), id: () => key });
          },
          objectFromSharedKey: (key) => {
            routes.push(`sharing:${key}`);
            return Promise.resolve({ ...fakeObject(16), id: () => key });
          },
        };
        const delivered: Uint8Array[] = [];
        const messages: WorkerToMainMessage[] = [];
        const logs: WorkerToMainMessage[] = [];
        const createSdk = vi.fn(() => Promise.resolve(sdk));
        const coordinator = createSiaWorkerComposition({
          byteSource: { cache },
          capabilities: permissiveCapabilities(),
          createSdk,
          loadPipeline: { async run(request) {
            const chunks: Uint8Array[] = [];
            for await (const chunk of request.source.read({ length: 4, offset: 0 }, request)) chunks.push(chunk);
            delivered.push(concatBytes(chunks));
            return readyLoadResult();
          } },
          logSink: (message) => logs.push(message),
          post: (message) => messages.push(message),
          supportsWorkerMse: () => false,
        });
        let requestId = 0;
        const connect = async (indexerUrl: string, seed: number) => {
          await coordinator.handleMessage({ config: { ...WORKER_CONFIG, indexerUrl }, log: 'debug', requestId: ++requestId, type: MainToWorkerMessageType.HELLO });
          const hello = messages.find((message) => message.type === WorkerToMainMessageType.HELLO_OK);
          if (hello?.type !== WorkerToMainMessageType.HELLO_OK) throw new Error('Missing HELLO_OK');
          await coordinator.handleMessage({ envelope: await encryptToWorker(hello.publicKey, new Uint8Array(32).fill(seed), keyType), requestId: ++requestId, type: MainToWorkerMessageType.APP_KEY });
        };
        const load = async (src = 'a', refreshSdk = false) => {
          const before = delivered.length;
          await coordinator.handleMessage({ preload: 'auto', refreshSdk, requestId: ++requestId, sourceKind: keyType === 'sharing' ? 'shared' : 'app', src, type: MainToWorkerMessageType.SOURCE });
          expect(logs.filter((message) => message.type === WorkerToMainMessageType.LOG && message.name === 'object.resolved').at(-1)?.requestId).toBe(requestId);
          expect(delivered).toHaveLength(before + 1);
          expect(delivered.at(-1)).toEqual(new Uint8Array(4).fill(src === 'a' ? 7 : 9));
        };
        await connect('https://one.example', 1);
        await load();
        await load();
        expect(downloads).toEqual(['a']);
        await load('b');
        expect(downloads).toEqual(['a', 'b']);
        await load('a', true);
        expect(downloads).toHaveLength(injected ? 2 : 3);
        await connect('https://two.example', 1);
        await load();
        expect(downloads).toHaveLength(injected ? 2 : 4);
        await connect('https://two.example', 2);
        await load();
        expect(downloads).toHaveLength(injected ? 2 : 5);
        expect(createSdk).toHaveBeenCalledTimes(4);
        expect(routes).toEqual(['a', 'a', 'b', 'a', 'a', 'a'].map((key) => `${keyType}:${key}`));
        if (cache) expect(cache.size).toBe(2);
      }
    },
  );

  // Deferred SDK construction exposes completion order without contacting a renter.
  async function pendingSdkSession(keyType: 'app' | 'sharing' = 'app', freshSeeds = false) {
    const builds: { reject: (error: Error) => void; resolve: (sdk: SiaByteSourceSdk) => void }[] = [];
    const createSdk = vi.fn((_config: unknown, _app: null | Uint8Array, _sharing: null | Uint8Array) => new Promise<SiaByteSourceSdk>((resolve, reject) => {
      builds.push({ reject, resolve });
    }));
    const messages: WorkerToMainMessage[] = [];
    const handshake = createSessionHandshake();
    const pipeline = new FakeLoadPipeline();
    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      handshake,
      ...(freshSeeds ? {
        handshake: new Proxy(handshake, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            const isSeed = property === 'seed' || property === 'sharingSeed';
            return isSeed && value instanceof Uint8Array ? new Uint8Array(value) : value;
          },
        }),
      } : {}),
      loadPipeline: pipeline,
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });
    await coordinator.handleMessage({ config: WORKER_CONFIG, requestId: 1, type: MainToWorkerMessageType.HELLO });
    const hello = messages.find((message) => message.type === WorkerToMainMessageType.HELLO_OK);
    if (hello?.type !== WorkerToMainMessageType.HELLO_OK) throw new Error('Missing HELLO_OK');
    await coordinator.handleMessage({
      envelope: await encryptToWorker(hello.publicKey, new Uint8Array(32).fill(9), keyType),
      requestId: 2,
      type: MainToWorkerMessageType.APP_KEY,
    });
    const source = (requestId: number, refreshSdk = false) => coordinator.handleMessage({
      preload: 'auto', refreshSdk, requestId, src: 'fmp4', type: MainToWorkerMessageType.SOURCE,
    });
    return { builds, coordinator, createSdk, handshake, messages, pipeline, publicKey: hello.publicKey, source };
  }

  it.each(['method', 'message'] as const)('releases the resolved SDK once on destroy by %s', async (path) => {
    const { builds, coordinator, source } = await pendingSdkSession();
    const load = source(3);
    await flush();
    const sdk = {
      ...fakeSiaSdk(new Uint8Array(2048)).sdk,
      dispose: vi.fn(function (this: { released: boolean }) { this.released = true; }),
      released: false,
    };
    builds[0].resolve(sdk);
    await load;
    if (path === 'method') coordinator.destroy();
    else await coordinator.handleMessage({ requestId: 4, type: MainToWorkerMessageType.DESTROY });
    coordinator.destroy();
    await flush();
    expect(sdk.dispose).toHaveBeenCalledTimes(1);
    expect(sdk.released).toBe(true);
  });

  it('prevents object resolution when destroy follows SDK caching before source continuation', async () => {
    const events: string[] = [];
    const messages: WorkerToMainMessage[] = [];
    const sdk = {
      ...fakeSiaSdk(new Uint8Array(2048)).sdk,
      dispose: vi.fn(() => { events.push('dispose'); }),
    };
    const object = vi.spyOn(sdk, 'object');
    const download = vi.spyOn(sdk, 'download');
    const createSdk = vi.fn(() => Promise.resolve(sdk));
    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: new FakeLoadPipeline(),
      logSink: (message) => {
        if (message.name === 'sdk.built') {
          events.push('built');
          // The build caches the SDK before this microtask resumes the suspended source.
          queueMicrotask(() => {
            events.push('destroy');
            coordinator.destroy();
          });
        }
      },
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });
    await coordinator.handleMessage({ config: WORKER_CONFIG, log: 'info', requestId: 1, type: MainToWorkerMessageType.HELLO });
    const hello = messages.find((message) => message.type === WorkerToMainMessageType.HELLO_OK);
    if (hello?.type !== WorkerToMainMessageType.HELLO_OK) throw new Error('Missing HELLO_OK');
    await coordinator.handleMessage({
      envelope: await encryptToWorker(hello.publicKey, new Uint8Array(32).fill(9)),
      requestId: 2,
      type: MainToWorkerMessageType.APP_KEY,
    });

    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    coordinator.destroy();
    await coordinator.handleMessage({ preload: 'auto', requestId: 4, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();

    expect(events).toEqual(['built', 'destroy', 'dispose']);
    expect(createSdk).toHaveBeenCalledTimes(1);
    expect(sdk.dispose).toHaveBeenCalledTimes(1);
    expect(object).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK ||
      message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
  });

  it.each([false, true])('releases pending and obsolete SDK results after destroy with shared result %s', async (shared) => {
    const { builds, coordinator, messages, source } = await pendingSdkSession();
    const first = source(3);
    const second = source(4, true);
    await flush();
    coordinator.destroy();
    const disposeOld = vi.fn();
    const disposeLatest = vi.fn();
    const latest = { ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose: disposeLatest };
    builds[1].resolve(latest);
    builds[0].resolve(shared ? latest : { ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose: disposeOld } as SiaByteSourceSdk);
    await Promise.all([first, second]);
    await flush();
    expect(disposeOld).toHaveBeenCalledTimes(shared ? 0 : 1);
    expect(disposeLatest).toHaveBeenCalledTimes(1);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK ||
      message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
  });

  it('keeps the old SDK alive while a superseded object lookup is still pending', async () => {
    const { builds, coordinator, source } = await pendingSdkSession();
    let resolveObject!: (object: SiaObjectLike) => void;
    const pendingObject = new Promise<SiaObjectLike>((resolve) => { resolveObject = resolve; });
    const oldSdk = {
      ...fakeSiaSdk(new Uint8Array(2048)).sdk,
      dispose: vi.fn(),
      object: vi.fn(() => pendingObject),
    };
    const first = source(3);
    await flush();
    builds[0].resolve(oldSdk);
    await flush();
    expect(oldSdk.object).toHaveBeenCalledTimes(1);
    const second = source(4, true);
    await flush();
    const nextSdk = { ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose: vi.fn() };
    builds[1].resolve(nextSdk);
    try {
      await second;
      await flush();
      expect(oldSdk.dispose).not.toHaveBeenCalled();
    } finally {
      resolveObject(fakeObject(2048));
      await first;
      coordinator.destroy();
    }
    await flush();
    expect(oldSdk.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps the old SDK alive until a cancelled download finishes opening', async () => {
    const { builds, coordinator, pipeline, source } = await pendingSdkSession();
    let resolveDownload!: (stream: ReadableStream<Uint8Array>) => void;
    const pendingDownload = new Promise<ReadableStream<Uint8Array>>((resolve) => { resolveDownload = resolve; });
    const oldSdk = {
      ...fakeSiaSdk(new Uint8Array(2048)).sdk,
      dispose: vi.fn(),
      download: vi.fn(() => pendingDownload),
    };
    const first = source(3);
    await flush();
    builds[0].resolve(oldSdk);
    await first;
    // The fake pipeline records the source without starting a read.
    const byteSource = pipeline.calls[0].source;
    const read = byteSource.read({ length: 8, offset: 0 }, { loadGeneration: 1 }).getReader().read().catch(() => undefined);
    await flush();
    expect(oldSdk.download).toHaveBeenCalledTimes(1);
    const second = source(4, true);
    await flush();
    builds[1].resolve({ ...fakeSiaSdk(new Uint8Array(2048)).sdk });
    try {
      await second;
      await flush();
      expect(oldSdk.dispose).not.toHaveBeenCalled();
    } finally {
      resolveDownload(new ReadableStream({ start(controller) { controller.close(); } }));
      await read;
      coordinator.destroy();
    }
    await flush();
    expect(oldSdk.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps the old SDK alive until a cancelled download closes', async () => {
    const { builds, coordinator, pipeline, source } = await pendingSdkSession();
    let finishCancel!: () => void;
    const cancellation = new Promise<void>((resolve) => { finishCancel = resolve; });
    const oldSdk = {
      ...fakeSiaSdk(new Uint8Array(2048)).sdk,
      dispose: vi.fn(),
      download: vi.fn(() => new ReadableStream<Uint8Array>({ cancel: () => cancellation })),
    };
    const first = source(3);
    await flush();
    builds[0].resolve(oldSdk);
    await first;
    const read = pipeline.calls[0].source.read({ length: 8, offset: 0 }, { loadGeneration: 1 }).getReader().read().catch(() => undefined);
    await flush();
    expect(oldSdk.download).toHaveBeenCalledTimes(1);
    const second = source(4, true);
    await flush();
    builds[1].resolve({ ...fakeSiaSdk(new Uint8Array(2048)).sdk });
    try {
      await second;
      await flush();
      expect(oldSdk.dispose).not.toHaveBeenCalled();
    } finally {
      finishCancel();
      await read;
      coordinator.destroy();
    }
    await flush();
    expect(oldSdk.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a shared SDK owned until destroy and releases it once', async () => {
    const { builds, coordinator, source } = await pendingSdkSession();
    const first = source(3);
    const second = source(4, true);
    await flush();
    const dispose = vi.fn();
    const sdk = { ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose };
    builds[1].resolve(sdk);
    await second;
    builds[0].resolve(sdk);
    await first;
    const third = source(5, true);
    await flush();
    builds[2].resolve(sdk);
    await third;
    await flush();
    expect(dispose).not.toHaveBeenCalled();
    coordinator.destroy();
    await flush();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['throws', 'rejects'] as const)('swallows SDK disposal that %s', async (failure) => {
    const { builds, coordinator, source } = await pendingSdkSession();
    const load = source(3);
    await flush();
    const dispose = vi.fn(() => {
      if (failure === 'throws') throw new Error('dispose failed');
      return Promise.reject(new Error('dispose failed'));
    });
    builds[0].resolve({ ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose } as SiaByteSourceSdk);
    await load;
    expect(() => coordinator.destroy()).not.toThrow();
    await flush();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('reuses the SDK after detach and reattach', async () => {
    const { builds, coordinator, createSdk, source } = await pendingSdkSession();
    const load = source(3);
    await flush();
    const dispose = vi.fn();
    builds[0].resolve({ ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose } as SiaByteSourceSdk);
    await load;
    await coordinator.handleMessage({ requestId: 4, type: MainToWorkerMessageType.DETACH });
    await coordinator.handleMessage({ requestId: 5, type: MainToWorkerMessageType.ATTACH });
    await source(6);
    expect(createSdk).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    coordinator.destroy();
    await flush();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('leaves a directly injected SDK with its caller and preserves abandonment', async () => {
    const dispose = vi.fn();
    const onAbandon = vi.fn();
    const coordinator = createSiaWorkerComposition({
      onAbandon,
      post: () => undefined,
      sdk: { ...fakeSiaSdk(new Uint8Array(2048)).sdk, dispose } as SiaByteSourceSdk,
      supportsWorkerMse: () => false,
    });
    await coordinator.handleMessage({ requestId: 1, type: MainToWorkerMessageType.DETACH });
    coordinator.destroy();
    coordinator.destroy();
    await flush();
    expect(onAbandon).toHaveBeenCalledTimes(2);
    expect(dispose).not.toHaveBeenCalled();
  });

  it.each(['app', 'sharing'] as const)(
    'keeps %s build bytes alive through encrypted credential changes and scrubs them after settlement', async (keyType) => {
      const { builds, coordinator, createSdk, handshake, publicKey, source } = await pendingSdkSession(keyType);
      const first = source(3);
      await flush();
      const supplied = createSdk.mock.calls[0][keyType === 'app' ? 1 : 2]!;
      expect(supplied).not.toBe(keyType === 'app' ? handshake.seed : handshake.sharingSeed);
      for (const value of [4, 9]) {
        await coordinator.handleMessage({
          envelope: await encryptToWorker(publicKey, new Uint8Array(32).fill(value), keyType),
          requestId: 4, type: MainToWorkerMessageType.APP_KEY,
        });
      }
      const second = source(5);
      await flush();
      expect(createSdk).toHaveBeenCalledTimes(1);
      expect(Array.from(supplied)).toEqual(Array(32).fill(9));
      builds[0].resolve(fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk);
      await Promise.all([first, second]);
      expect(Array.from(supplied)).toEqual(Array(32).fill(0));
      const retry = source(6, true);
      await flush();
      const rejected = createSdk.mock.calls[1][keyType === 'app' ? 1 : 2]!;
      expect(Array.from(rejected)).toEqual(Array(32).fill(9));
      builds[1].reject(new Error('connection failed'));
      await retry;
      expect(Array.from(rejected)).toEqual(Array(32).fill(0));
    },
  );

  it.each(['app', 'sharing'] as const)(
    'reuses SDKs when injected handshake getters return fresh equal %s seeds', async (keyType) => {
      const { builds, createSdk, messages, source } = await pendingSdkSession(keyType, true);
      const first = source(3);
      await flush();
      const second = source(4);
      await flush();
      const pendingBuildCount = builds.length;
      const dispose = vi.fn();
      const sdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose };
      for (const build of builds) build.resolve(sdk);
      await Promise.all([first, second]);
      const third = source(5);
      await flush();
      for (const build of builds) build.resolve(sdk);
      await third;
      expect(pendingBuildCount).toBe(1);
      expect(createSdk).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
        .map((message) => message.requestId)).toEqual([4, 5]);
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
    },
  );

  it.each(['app', 'sharing'] as const)(
    'replaces a pending SDK after the %s credential is scrubbed and replaced with zeros', async (keyType) => {
      const { builds, coordinator, createSdk, messages, publicKey, source } = await pendingSdkSession(keyType);
      const first = source(3);
      await flush();
      await coordinator.handleMessage({
        envelope: await encryptToWorker(publicKey, new Uint8Array(32), keyType),
        requestId: 4, type: MainToWorkerMessageType.APP_KEY,
      });
      const second = source(5);
      await flush();
      const buildCount = builds.length;
      const disposeOld = vi.fn();
      const disposeCurrent = vi.fn();
      const oldSdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose: disposeOld };
      const currentSdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(2)).sdk, dispose: disposeCurrent };
      if (builds[1]) {
        builds[1].resolve(currentSdk);
        await second;
      }
      builds[0].resolve(oldSdk);
      await Promise.all([first, second]);
      await flush();
      expect(buildCount).toBe(2);
      await source(6);
      expect(createSdk).toHaveBeenCalledTimes(2);
      expect(disposeOld).toHaveBeenCalledTimes(1);
      expect(disposeCurrent).not.toHaveBeenCalled();
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
        .map((message) => message.requestId)).toEqual([5, 6]);
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
    },
  );

  it.each(['app', 'sharing'] as const)(
    'replaces a cached SDK after the %s credential is scrubbed and replaced with zeros', async (keyType) => {
      const { builds, coordinator, createSdk, publicKey, source } = await pendingSdkSession(keyType);
      const first = source(3);
      await flush();
      const disposeOld = vi.fn();
      builds[0].resolve({ ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose: disposeOld });
      await first;
      await coordinator.handleMessage({
        envelope: await encryptToWorker(publicKey, new Uint8Array(32), keyType),
        requestId: 4, type: MainToWorkerMessageType.APP_KEY,
      });
      const second = source(5);
      await flush();
      const buildCount = builds.length;
      builds[1]?.resolve(fakeSiaSdk(new Uint8Array(2048).fill(2)).sdk);
      await second;
      await flush();
      expect(buildCount).toBe(2);
      expect(createSdk).toHaveBeenCalledTimes(2);
      expect(disposeOld).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['app', 'sharing'] as const)(
    'reuses pending and cached SDKs after fresh envelopes carry the same %s seed', async (keyType) => {
      const { builds, coordinator, createSdk, publicKey, source } = await pendingSdkSession(keyType);
      const first = source(3);
      await flush();
      await coordinator.handleMessage({
        envelope: await encryptToWorker(publicKey, new Uint8Array(32).fill(9), keyType),
        requestId: 4, type: MainToWorkerMessageType.APP_KEY,
      });
      const second = source(5);
      await flush();
      const dispose = vi.fn();
      const sdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose };
      for (const build of builds) build.resolve(sdk);
      await Promise.all([first, second]);
      await coordinator.handleMessage({
        envelope: await encryptToWorker(publicKey, new Uint8Array(32).fill(9), keyType),
        requestId: 6, type: MainToWorkerMessageType.APP_KEY,
      });
      const third = source(7);
      await flush();
      for (const build of builds) build.resolve(sdk);
      await third;
      expect(createSdk).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
    },
  );

  it('shares a pending SDK across overlapping sources on the same connection', async () => {
    const { builds, createSdk, messages, source } = await pendingSdkSession();
    const first = source(3);
    const second = source(4);
    await flush();
    const sdk = fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk;
    for (const build of builds) build.resolve(sdk);
    await Promise.all([first, second]);
    expect(createSdk).toHaveBeenCalledTimes(1);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
      .map((message) => message.requestId)).toEqual([4]);
  });

  it.each(['refresh', 'config', 'app seed', 'sharing seed'] as const)(
    'keeps the newer SDK when a pending build finishes after changing %s', async (change) => {
      const { builds, coordinator, createSdk, messages, publicKey, source } = await pendingSdkSession();
      const first = source(3);
      await flush();
      if (change === 'config') {
        await coordinator.handleMessage({
          config: { ...WORKER_CONFIG, indexerUrl: 'https://other.example' },
          requestId: 4, type: MainToWorkerMessageType.HELLO,
        });
      } else if (change === 'app seed' || change === 'sharing seed') {
        await coordinator.handleMessage({
          envelope: await encryptToWorker(publicKey, new Uint8Array(32).fill(7), change === 'sharing seed' ? 'sharing' : 'app'),
          requestId: 4, type: MainToWorkerMessageType.APP_KEY,
        });
      }
      const second = source(5, change === 'refresh');
      await flush();
      expect(builds).toHaveLength(2);
      const disposeOld = vi.fn();
      const disposeCurrent = vi.fn();
      const oldSdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose: disposeOld };
      const currentSdk = { ...fakeSiaSdk(new Uint8Array(2048).fill(2)).sdk, dispose: disposeCurrent };
      builds[1].resolve(currentSdk);
      await second;
      builds[0].resolve(oldSdk);
      await first;
      await flush();
      expect(disposeCurrent).not.toHaveBeenCalled();
      await source(6);
      expect(createSdk).toHaveBeenCalledTimes(2);
      expect(disposeCurrent).not.toHaveBeenCalled();
      expect(disposeOld).toHaveBeenCalledTimes(1);
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
        .map((message) => message.requestId)).toEqual([5, 6]);
      expect(messages.filter((message) => message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
    },
  );

  it('joins a pending refresh instead of using the cached SDK', async () => {
    const { builds, createSdk, messages, source } = await pendingSdkSession();
    const first = source(3);
    await flush();
    const disposeOld = vi.fn();
    builds[0].resolve({ ...fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk, dispose: disposeOld });
    await first;
    const refresh = source(4, true);
    const latest = source(5);
    await flush();
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
      .map((message) => message.requestId)).toEqual([3]);
    builds[1].resolve(fakeSiaSdk(new Uint8Array(2048).fill(2)).sdk);
    await Promise.all([refresh, latest]);
    await flush();
    expect(createSdk).toHaveBeenCalledTimes(2);
    expect(disposeOld).toHaveBeenCalledTimes(1);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
      .map((message) => message.requestId)).toEqual([3, 5]);
  });

  it('keeps a replacement pending after an older build rejects', async () => {
    const { builds, createSdk, messages, source } = await pendingSdkSession();
    const first = source(3);
    const replacement = source(4, true);
    await flush();
    builds[0].reject(new Error('older bootstrap failed'));
    await first;
    const latest = source(5);
    await flush();
    for (const build of builds.slice(1)) build.resolve(fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk);
    await Promise.all([replacement, latest]);
    expect(createSdk).toHaveBeenCalledTimes(2);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.ERROR)).toEqual([]);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
      .map((message) => message.requestId)).toEqual([5]);
  });

  it('retries SDK creation after a shared pending build fails', async () => {
    const { builds, createSdk, messages, source } = await pendingSdkSession();
    const first = source(3);
    const second = source(4);
    await flush();
    for (const build of builds) build.reject(new Error('bootstrap failed'));
    await Promise.all([first, second]);
    const retry = source(5);
    await flush();
    builds.at(-1)!.resolve(fakeSiaSdk(new Uint8Array(2048).fill(1)).sdk);
    await retry;
    expect(createSdk).toHaveBeenCalledTimes(2);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.ERROR)
      .map((message) => message.requestId)).toEqual([4]);
    expect(messages.filter((message) => message.type === WorkerToMainMessageType.SOURCE_OK)
      .map((message) => message.requestId)).toEqual([5]);
  });

  it('builds the SDK from HELLO config + decrypted APP_KEY seed on the first SOURCE', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const built: { config: undefined | WorkerConfig; seed: null | Uint8Array }[] = [];
    const createSdk: (config: undefined | WorkerConfig, seed: null | Uint8Array) => Promise<SiaByteSourceSdk> = vi.fn(
      (config: undefined | WorkerConfig, seed: null | Uint8Array) => {
        built.push({ config, seed: seed?.slice() ?? null });
        return Promise.resolve(sdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    await coordinator.handleMessage({ config: WORKER_CONFIG, requestId: 1, type: MainToWorkerMessageType.HELLO });
    const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
    expect(helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey.byteLength : 0).toBe(32);

    const seed = new Uint8Array(32).fill(9);
    const envelope = await encryptToWorker(
      helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32),
      seed,
    );
    await coordinator.handleMessage({ envelope, requestId: 2, type: MainToWorkerMessageType.APP_KEY });
    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: 'pin-key', type: MainToWorkerMessageType.SOURCE });
    await flush();

    // The SDK must NOT be built before a SOURCE needs it, and must be built
    // exactly once with the live config + decrypted seed (never the wire
    // ciphertext).
    expect(built).toHaveLength(1);
    expect(built[0].config).toEqual(WORKER_CONFIG);
    expect(built[0].seed).toEqual(seed);
    const ok = messages.find((m) => m.type === WorkerToMainMessageType.SOURCE_OK);
    expect(ok?.type === WorkerToMainMessageType.SOURCE_OK && ok.info.container).toBe('mp4');
  });

  it('reuses the memoized SDK for repeat loads and rebuilds + disposes it on a connection change', async () => {
    const payload = new Uint8Array(2048).fill(1);
    const sdkA = fakeSiaSdk(payload).sdk;
    const sdkB = fakeSiaSdk(payload).sdk;
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const built: string[] = [];
    const createSdk: (config: undefined | WorkerConfig, seed: null | Uint8Array) => Promise<SiaByteSourceSdk> = vi.fn(
      (config: undefined | WorkerConfig) => {
        const tag = config?.indexerUrl === 'https://one.example' ? 'A' : 'B';
        built.push(tag);
        return Promise.resolve({
          ...(tag === 'A' ? sdkA : sdkB),
          dispose: tag === 'A' ? disposeA : disposeB,
        } as SiaByteSourceSdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];
    const pipeline = new FakeLoadPipeline([
      readyLoadResult(),
      readyLoadResult(),
      readyLoadResult(),
    ]);
    const load = async (requestId: number, indexerUrl: string): Promise<void> => {
      await coordinator.handleMessage({ config: { ...WORKER_CONFIG, indexerUrl }, requestId, type: MainToWorkerMessageType.HELLO });
      const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
      const envelope = await encryptToWorker(
        helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32),
        new Uint8Array(32).fill(9),
      );
      await coordinator.handleMessage({ envelope, requestId: requestId + 1, type: MainToWorkerMessageType.APP_KEY });
      await coordinator.handleMessage({ preload: 'auto', requestId: requestId + 2, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
      await flush();
    };

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: pipeline,
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    await load(1, 'https://one.example');
    expect(built).toEqual(['A']);
    // Same connection, second SOURCE: memoized SDK, no rebuild.
    await coordinator.handleMessage({ preload: 'auto', requestId: 100, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toEqual(['A']);
    expect(disposeA).not.toHaveBeenCalled();

    await load(4, 'https://two.example');
    expect(built).toEqual(['A', 'B']);
    // The connection changed: the old SDK was disposed before the new one took over.
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).not.toHaveBeenCalled();
  });

  it('rebuilds + disposes the memoized SDK for a SOURCE carrying the refresh flag, on an unchanged connection', async () => {
    // An availability-recovery restart posts a SOURCE with `refreshSdk`: the
    // pooled SDK (and its stale renter/host view) is exactly what made the
    // data unavailable, so the flag forces a fresh connection even when the
    // handshake is byte-identical.
    const payload = new Uint8Array(2048).fill(1);
    const sdkA = fakeSiaSdk(payload).sdk;
    const sdkB = fakeSiaSdk(payload).sdk;
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const built: string[] = [];
    const createSdk: (config: undefined | WorkerConfig, seed: null | Uint8Array) => Promise<SiaByteSourceSdk> = vi.fn(
      (_config: undefined | WorkerConfig) => {
        built.push('A');
        return Promise.resolve({
          ...(built.length === 1 ? sdkA : sdkB),
          dispose: built.length === 1 ? disposeA : disposeB,
        } as SiaByteSourceSdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];
    const pipeline = new FakeLoadPipeline([readyLoadResult(), readyLoadResult(), readyLoadResult()]);
    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: pipeline,
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    await coordinator.handleMessage({ config: WORKER_CONFIG, requestId: 1, type: MainToWorkerMessageType.HELLO });
    const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
    const envelope = await encryptToWorker(
      helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32),
      new Uint8Array(32).fill(9),
    );
    await coordinator.handleMessage({ envelope, requestId: 2, type: MainToWorkerMessageType.APP_KEY });

    // First load: the SDK is built once.
    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toEqual(['A']);

    // Same connection, second load, no flag: memoized SDK, no rebuild.
    await coordinator.handleMessage({ preload: 'auto', requestId: 100, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toEqual(['A']);
    expect(disposeA).not.toHaveBeenCalled();

    // Same connection, third load, WITH the refresh flag: the memoized SDK is
    // disposed and a fresh one is built (a new connection re-resolves the
    // renter set from the indexer).
    await coordinator.handleMessage({ preload: 'auto', refreshSdk: true, requestId: 101, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toEqual(['A', 'A']);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).not.toHaveBeenCalled();
  });

  it('rebuilds + disposes the memoized SDK when a HELLO presence flag scrubs a seed on an identical config', async () => {
    const payload = new Uint8Array(2048).fill(1);
    const sdkA = fakeSiaSdk(payload).sdk;
    const sdkB = fakeSiaSdk(payload).sdk;
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const built: { seed: null | Uint8Array; sharingSeed: null | Uint8Array; }[] = [];
    const createSdk = vi.fn(
      (
        _config: undefined | WorkerConfig,
        seed: null | Uint8Array,
        sharingSeed: null | Uint8Array,
      ) => {
        built.push({ seed: seed?.slice() ?? null, sharingSeed: sharingSeed?.slice() ?? null });
        const tag = sharingSeed === null ? 'B' : 'A';
        return Promise.resolve({
          ...(tag === 'A' ? sdkA : sdkB),
          dispose: tag === 'A' ? disposeA : disposeB,
        } as SiaByteSourceSdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];
    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: new FakeLoadPipeline([readyLoadResult(), readyLoadResult()]),
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    // Session 1: HELLO declares BOTH seed providers present; both seeds land
    // in their slots and the first SOURCE builds one SDK keyed on both.
    await coordinator.handleMessage({ appSeed: true, config: WORKER_CONFIG, requestId: 1, sharingSeed: true, type: MainToWorkerMessageType.HELLO });
    const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
    const helloPublic = helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32);
    const appSeed = new Uint8Array(32).fill(0x1a);
    const sharingSeed = new Uint8Array(32).fill(0x1b);
    await coordinator.handleMessage({ envelope: await encryptToWorker(helloPublic, appSeed), requestId: 2, type: MainToWorkerMessageType.APP_KEY });
    await coordinator.handleMessage({ envelope: await encryptToWorker(helloPublic, sharingSeed, 'sharing'), requestId: 3, type: MainToWorkerMessageType.APP_KEY });
    await coordinator.handleMessage({ preload: 'auto', requestId: 4, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toHaveLength(1);
    expect(built[0]).toEqual({ seed: appSeed, sharingSeed });

    // Session 2: the host removed getSharingKeySeed but re-attaches the SAME
    // config — HELLO declares sharingSeed: false, so the sharing slot is
    // scrubbed even though workerConfigsEqual stays true. The memoized-SDK
    // guard now sees sharingSeed null and the next SOURCE rebuilds + disposes SDK A.
    await coordinator.handleMessage({ appSeed: true, config: WORKER_CONFIG, requestId: 5, sharingSeed: false, type: MainToWorkerMessageType.HELLO });
    await coordinator.handleMessage({ preload: 'auto', requestId: 6, src: 'fmp4', type: MainToWorkerMessageType.SOURCE });
    await flush();

    expect(built).toHaveLength(2);
    expect(built[1]).toEqual({ seed: appSeed, sharingSeed: null });
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).not.toHaveBeenCalled();
  });

  it('passes a decrypted sharing seed to createSdk when the APP_KEY envelope is keyed sharing', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const built: { config: undefined | WorkerConfig; seed: null | Uint8Array; sharingSeed: null | Uint8Array; }[] = [];
    const createSdk = vi.fn(
      (
        config: undefined | WorkerConfig,
        seed: null | Uint8Array,
        sharingSeed: null | Uint8Array,
      ) => {
        built.push({ config, seed: seed?.slice() ?? null, sharingSeed: sharingSeed?.slice() ?? null });
        return Promise.resolve(sdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    // A `keyType: 'sharing'` envelope lands in the sharing-seed slot only.
    await coordinator.handleMessage({ config: WORKER_CONFIG, requestId: 1, type: MainToWorkerMessageType.HELLO });
    const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
    const sharingSeed = new Uint8Array(32).fill(0x7a);
    const envelope = await encryptToWorker(
      helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32),
      sharingSeed,
      'sharing',
    );
    expect(envelope.keyType).toBe('sharing');
    await coordinator.handleMessage({ envelope, requestId: 2, type: MainToWorkerMessageType.APP_KEY });

    // A share-URL src drives the lazy SDK build exactly once, carrying the
    // decrypted sharing seed and no app-key seed.
    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: shareSrc(), type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toHaveLength(1);
    expect(built[0].config).toEqual(WORKER_CONFIG);
    expect(built[0].seed).toBeNull();
    expect(built[0].sharingSeed).toEqual(sharingSeed);
  });

  it('falls back to the app-key seed (sharingSeed null) when the envelope is untagged', async () => {
    const { sdk } = fakeSiaSdk(new Uint8Array(2048).fill(1));
    const built: { config: undefined | WorkerConfig; seed: null | Uint8Array; sharingSeed: null | Uint8Array; }[] = [];
    const createSdk = vi.fn(
      (
        config: undefined | WorkerConfig,
        seed: null | Uint8Array,
        sharingSeed: null | Uint8Array,
      ) => {
        built.push({ config, seed: seed?.slice() ?? null, sharingSeed: sharingSeed?.slice() ?? null });
        return Promise.resolve(sdk);
      },
    );
    const messages: WorkerToMainMessage[] = [];

    const coordinator = createSiaWorkerComposition({
      capabilities: permissiveCapabilities(),
      createSdk,
      loadPipeline: new FakeLoadPipeline(),
      post: (message) => messages.push(message),
      supportsWorkerMse: () => false,
    });

    // An untagged envelope is the original app-key handshake (backward compat).
    await coordinator.handleMessage({ config: WORKER_CONFIG, requestId: 1, type: MainToWorkerMessageType.HELLO });
    const helloOk = messages.find((m) => m.type === WorkerToMainMessageType.HELLO_OK);
    const seed = new Uint8Array(32).fill(0x3b);
    const envelope = await encryptToWorker(
      helloOk?.type === WorkerToMainMessageType.HELLO_OK ? helloOk.publicKey : new Uint8Array(32),
      seed,
    );
    expect(envelope.keyType).toBeUndefined();
    await coordinator.handleMessage({ envelope, requestId: 2, type: MainToWorkerMessageType.APP_KEY });

    await coordinator.handleMessage({ preload: 'auto', requestId: 3, src: shareSrc(), type: MainToWorkerMessageType.SOURCE });
    await flush();
    expect(built).toHaveLength(1);
    expect(built[0].seed).toEqual(seed);
    expect(built[0].sharingSeed).toBeNull();
  });

  it('rejects at construction when neither sdk nor createSdk is wired', () => {
    expect(() =>
      createSiaWorkerComposition({
        capabilities: permissiveCapabilities(),
        post: () => undefined,
        supportsWorkerMse: () => false,
      }),
    ).toThrow(/requires.*sdk|createSdk/i);
  });
});

// ---- browser-only runtime capability check -----------------------------------

/** Browser page: a real `MediaSource` exists (skipped under SIA_TEST_ENV=node). */
const IN_BROWSER = typeof document !== 'undefined' && typeof MediaSource !== 'undefined';

describe('composition worker-MSE runtime capability check (browser)', () => {
  it.skipIf(!IN_BROWSER)('enables worker MSE only where the runtime can construct it in a dedicated worker', () => {
    // Chromium/Edge (and Safari ≥18.1 on their workers) expose the static
    // canConstructInDedicatedWorker flag; Firefox does not, so it falls back
    // to main-thread MSE. The composition's default check reads exactly that.
    const isFirefox = navigator.userAgent.includes('Firefox/');
    expect(defaultSupportsWorkerMse()).toBe(!isFirefox);
  });
});
