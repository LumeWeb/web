/** Exercises Uppy uploads through Sia testing's SDK-shaped upload and pin calls. */
import { expect, vi } from "vitest";
import Uppy, { type Meta } from "@uppy/core";
import {
  type BrowserAccess,
  MockPinnedObject,
  type MockSia,
  type PackedObject,
  type UploadSdk,
} from "@lumeweb/sia-testing/mock";
import { createSiaTest } from "@lumeweb/sia-testing/vitest";
import {
  AccessOutcome,
  createSiaAccess,
  PhraseValidation,
  type SiaAccessAdapter,
} from "@lumeweb/sia-app-access";
import type { SiaSession } from "@lumeweb/sia-app-access/sia";
import SiaUpload, {
  type SiaUploadBody,
  SiaUploadCancelledError,
  SiaUploadUncertainError,
  type UploadAccess,
  uploadToSia,
} from "../src/index.ts";

vi.mock("@siafoundation/sia-storage/wasm", () => ({
  encodedSize: () => 125_829_120,
  PinnedObject: MockPinnedObject,
}));

const siaTest = createSiaTest({
  backend: {
    app: {
      description: "Synthetic upload and pin checks",
      id: "a".repeat(64),
      name: "Uppy uploads",
      serviceUrl: "https://example.invalid",
    },
    kind: "mock",
  },
});

interface Scenario {
  access: UploadAccess;
  actor: ReturnType<MockSia["actor"]>;
  replace: () => void;
  restore: () => void;
  sdk: {
    appKey(): { free(): void; publicKey(): string };
    close(): Promise<void>;
  };
  uppy: Uppy<Meta, SiaUploadBody>;
}
interface SiaFixture {
  mock: MockSia;
  ownerAccess: BrowserAccess;
}

function addSecond(uppy: Uppy<Meta, SiaUploadBody>) {
  return uppy.addFile({
    data: new File(["second"], "second.txt", { type: "text/plain" }),
    name: "second.txt",
    type: "text/plain",
  });
}

function attempts(mock: MockSia, operation: "pin" | "upload") {
  return mock
    .history()
    .filter(
      (row) =>
        row.operation === (operation === "upload" ? "packed-add" : operation) &&
        !row.stage,
    );
}

function packedAdapter(sia: SiaFixture, actor: ReturnType<MockSia["actor"]>) {
  const packed = sia.mock.packedSdk({
    access: sia.ownerAccess,
    as: actor,
    maxBytes: 32,
    maxObjects: 2,
    platform: "browser",
  });
  const originals = new WeakMap<object, PackedObject>();
  let direct: undefined | UploadSdk;
  const sdk = {
    appKey: () => ({
      free: () => undefined,
      publicKey: () => "ed25519:account-1",
    }),
    close: async () => {
      await packed.close();
      await direct?.close();
    },
    pinObject: (object: object) =>
      originals.has(object)
        ? packed.pinObject(originals.get(object)!)
        : direct!.pinObject(object as MockPinnedObject),
    updateObjectMetadata: (object: object) =>
      packed.updateObjectMetadata(originals.get(object)!),
    upload: (draft: MockPinnedObject, stream: ReadableStream<Uint8Array>) => {
      direct ??= sia.mock.uploadSdk({
        access: sia.ownerAccess,
        as: actor,
        maxBytes: 32,
      });
      return direct.upload(draft, stream);
    },
    uploadPacked: (options: Parameters<typeof packed.uploadPacked>[0] = {}) => {
      const upload = packed.uploadPacked(options);
      let length = 0;
      return {
        add: async (stream: ReadableStream<Uint8Array>) => {
          const bytes = await upload.add(stream);
          length += bytes;
          return bytes;
        },
        cancel: () => upload.cancel(),
        finalize: async () =>
          (await upload.finalize()).map((object) => {
            const handle = {
              free: () => undefined,
              id: () => object.id(),
              updateMetadata: (bytes: Uint8Array) =>
                object.updateMetadata(bytes),
            };
            originals.set(handle, object);
            return handle;
          }),
        free: () => undefined,
        length: () => length,
      };
    },
  };
  return sdk;
}

async function withUpload(
  sia: SiaFixture,
  work: (scenario: Scenario) => Promise<void>,
  options: {
    metadata?: (file: File) => Uint8Array;
    onUncertain?: (
      fileId: string,
      error: SiaUploadUncertainError,
      sessionId: string,
    ) => void;
    pool?: { groupBytes?: number };
    subscribe?: boolean;
  } = {},
): Promise<void> {
  const actor = sia.mock.actor("uppy upload");
  const sdk = packedAdapter(sia, actor);
  let sessionId: null | string = "account-1";
  // Only the account identity changes here; upload and pin still run through the mock SDK.
  const otherAccount = Object.assign(Object.create(sdk) as typeof sdk, {
    appKey: () => ({
      free: () => undefined,
      publicKey: () => "ed25519:account-2",
    }),
  });
  const listeners = new Set<() => void>();
  const access = {
    getSnapshot: () => ({ activeSessionId: sessionId }),
    ...(options.subscribe
      ? {
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        }
      : {}),
    withSession: async <T>(work: (session: SiaSession) => Promise<T> | T) => {
      if (!sessionId) throw new Error("No account");
      return work(
        (sessionId === "account-2"
          ? otherAccount
          : sdk) as unknown as SiaSession,
      );
    },
  } as UploadAccess;
  const uppy = new Uppy<Meta, SiaUploadBody>();
  uppy.use(SiaUpload, {
    access,
    ...(options.metadata ? { metadata: options.metadata } : {}),
    ...(options.pool ? { pool: options.pool } : {}),
    ...(options.onUncertain
      ? {
          onUncertain: (file, error, activeSessionId) =>
            options.onUncertain!(file.id, error, activeSessionId),
        }
      : {}),
  });
  uppy.addFile({
    data: new File([Uint8Array.of(1, 2, 3)], "document.bin", {
      type: "application/octet-stream",
    }),
    name: "document.bin",
    type: "application/octet-stream",
  });
  try {
    await work({
      access,
      actor,
      replace: () => {
        sessionId = "account-2";
        for (const listener of [...listeners]) listener();
      },
      restore: () => {
        sessionId = "account-1-reconnected";
        for (const listener of [...listeners]) listener();
      },
      sdk,
      uppy,
    });
  } finally {
    uppy.destroy();
    await sdk.close();
  }
}

siaTest(
  "an acknowledged pin makes the uploaded bytes readable",
  async ({ sia }) => {
    await withUpload(
      sia,
      async ({ sdk, uppy }) => {
        const key = sdk.appKey();
        const freeKey = vi.spyOn(key, "free");
        vi.spyOn(sdk, "appKey").mockReturnValue(key);
        const successes: string[] = [];
        uppy.on("upload-success", (_file, response) =>
          successes.push(response.body?.objectId ?? ""),
        );
        expect((await uppy.upload())?.failed).toHaveLength(0);
        expect(successes).toHaveLength(1);
        expect(freeKey).toHaveBeenCalledTimes(1);
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
        expect(attempts(sia.mock, "pin")).toMatchObject([
          { committed: true, status: "completed" },
        ]);
        const reader = sia.mock.reader({
          access: sia.ownerAccess,
          as: sia.mock.actor("owner reader"),
        });
        try {
          const object = await reader.object(successes[0]!);
          expect([...object.metadata]).toEqual([9, 8]);
          expect(
            new Uint8Array(
              await new Response(await reader.download(object)).arrayBuffer(),
            ),
          ).toEqual(Uint8Array.of(1, 2, 3));
        } finally {
          await reader.close();
        }
      },
      { metadata: () => Uint8Array.of(9, 8) },
    );
  },
);

siaTest("two packed files stay separate and readable", async ({ sia }) => {
  await withUpload(sia, async ({ uppy }) => {
    addSecond(uppy);
    const objects = new Map<string, string>();
    uppy.on("upload-success", (file, response) =>
      objects.set(file!.name, response.body!.objectId),
    );
    expect((await uppy.upload())?.failed).toHaveLength(0);
    expect(
      sia.mock
        .history()
        .filter((row) => row.operation === "packed-finalize" && !row.stage),
    ).toHaveLength(2);
    expect(objects.size).toBe(2);
    expect(objects.get("document.bin")).not.toBe(objects.get("second.txt"));
    const reader = sia.mock.reader({
      access: sia.ownerAccess,
      as: sia.mock.actor("reader"),
    });
    try {
      const first = await reader.download({ id: objects.get("document.bin")! });
      expect(new Uint8Array(await new Response(first).arrayBuffer())).toEqual(
        Uint8Array.of(1, 2, 3),
      );
      const second = await reader.download({ id: objects.get("second.txt")! });
      expect(await new Response(second).text()).toBe("second");
    } finally {
      await reader.close();
    }
  });
});

siaTest(
  "each packed file keeps its metadata when the callback reuses a buffer",
  async ({ sia }) => {
    const metadata = Uint8Array.of(0);
    await withUpload(
      sia,
      async ({ uppy }) => {
        addSecond(uppy);
        expect((await uppy.upload())?.failed).toHaveLength(0);
        const reader = sia.mock.reader({
          access: sia.ownerAccess,
          as: sia.mock.actor("reader"),
        });
        try {
          for (const [name, expected] of [
            ["document.bin", 1],
            ["second.txt", 2],
          ] as const) {
            const file = uppy.getFiles().find((entry) => entry.name === name)!;
            expect(
              (await reader.object(file.response!.body!.objectId)).metadata,
            ).toEqual(Uint8Array.of(expected));
          }
        } finally {
          await reader.close();
        }
      },
      {
        metadata: (file) => {
          metadata[0] = file.name === "document.bin" ? 1 : 2;
          return metadata;
        },
      },
    );
  },
);

siaTest(
  "a throwing success listener does not fail other packed files",
  async ({ sia }) => {
    await withUpload(sia, async ({ uppy }) => {
      addSecond(uppy);
      const successes: string[] = [];
      const errors: Error[] = [];
      uppy.on("upload-success", (file) => {
        successes.push(file!.name);
        if (file!.name === "document.bin") throw new Error("listener failed");
      });
      uppy.on("upload-error", (_file, error) => errors.push(error));
      expect((await uppy.upload())?.failed).toHaveLength(0);
      expect(successes).toEqual(["document.bin", "second.txt"]);
      expect(errors).toHaveLength(0);
      expect(
        uppy.getFiles().every((file) => file.progress.uploadComplete),
      ).toBe(true);
    });
  },
);

siaTest(
  "a metadata rejection with no value does not fail another packed file",
  async ({ sia }) => {
    await withUpload(
      sia,
      async ({ uppy }) => {
        addSecond(uppy);
        const successes: string[] = [];
        const errors: string[] = [];
        uppy.on("upload-success", (file) => successes.push(file!.name));
        uppy.on("upload-error", (file) => errors.push(file!.name));
        const result = await uppy.upload();
        expect(result?.failed?.map((file) => file.name)).toEqual([
          "document.bin",
        ]);
        expect(successes).toEqual(["second.txt"]);
        expect(errors).toEqual(["document.bin"]);
      },
      {
        metadata: (file) => {
          // oxlint-disable-next-line typescript/only-throw-error -- A metadata callback may reject with any JavaScript value.
          if (file.name === "document.bin") throw undefined;
          return Uint8Array.of(2);
        },
      },
    );
  },
);

siaTest(
  "a packed commit reports shard progress before the pin",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      const file = uppy.getFiles()[0]!;
      const queuedId = addSecond(uppy);
      const progress: { bytesTotal: null | number; bytesUploaded: number }[] =
        [];
      uppy.on("upload-progress", (current, event) => {
        if (current?.id === file.id)
          progress.push({
            bytesTotal: event.bytesTotal,
            bytesUploaded: event.bytesUploaded,
          });
      });
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const writing = uppy.upload();
      try {
        await Promise.race([
          hold.started(),
          writing.then(() => {
            throw new Error("Upload ended before pin started");
          }),
        ]);
        // The mock reports synthetic shards as the add completes, before the pin.
        expect(progress.length).toBeGreaterThan(0);
        expect(progress.every(({ bytesTotal }) => bytesTotal === 3)).toBe(true);
        expect(uppy.getFile(file.id)?.progress.uploadComplete).toBe(false);
        expect(uppy.getFile(queuedId)?.progress.bytesTotal).toBe(6);
        expect(uppy.getFile(queuedId)?.progress.uploadComplete).toBe(false);
      } finally {
        hold.release();
      }
      expect((await writing)?.failed).toHaveLength(0);
      expect(uppy.getFile(file.id)?.progress.uploadComplete).toBe(true);
    });
  },
);

siaTest("a failed staged upload can retry before pinning", async ({ sia }) => {
  const outcomes: SiaUploadUncertainError[] = [];
  await withUpload(
    sia,
    async ({ actor, uppy }) => {
      const errors: Error[] = [];
      uppy.on("upload-error", (_file, error) => errors.push(error));
      sia.mock.mutationFaults.fail(
        { actor, operation: "packed-add", stage: "beforeCommit" },
        { code: "unavailable", times: 1 },
      );
      expect((await uppy.upload())?.failed).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: "unavailable" });
      expect(errors[0]).not.toBeInstanceOf(SiaUploadUncertainError);
      expect(attempts(sia.mock, "pin")).toHaveLength(0);
      expect(outcomes).toHaveLength(0);
      expect((await uppy.retryAll())?.failed).toHaveLength(0);
      expect(attempts(sia.mock, "upload")).toMatchObject([
        { status: "failed" },
        { committed: true, status: "completed" },
      ]);
      expect(attempts(sia.mock, "pin")).toHaveLength(1);
    },
    { onUncertain: (_id, error) => outcomes.push(error) },
  );
});

siaTest(
  "a lost pin reply keeps the committed object and blocks retry",
  async ({ sia }) => {
    const outcomes: SiaUploadUncertainError[] = [];
    await withUpload(
      sia,
      async ({ actor, uppy }) => {
        sia.mock.mutationFaults.loseReply(
          { actor, operation: "pin" },
          { times: 1 },
        );
        expect((await uppy.upload())?.failed).toHaveLength(1);
        expect(outcomes).toHaveLength(1);
        const objectId = outcomes[0]?.objectId;
        expect(objectId).toBeTruthy();
        const reader = sia.mock.reader({
          access: sia.ownerAccess,
          as: sia.mock.actor("owner reader"),
        });
        try {
          expect((await reader.object(objectId!)).id).toBe(objectId);
        } finally {
          await reader.close();
        }
        await uppy.retryAll();
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
        expect(attempts(sia.mock, "pin")).toMatchObject([
          { committed: true, status: "failed" },
        ]);
        expect(
          sia.mock.history().filter((row) => row.operation === "delete"),
        ).toHaveLength(0);
      },
      { onUncertain: (_id, error) => outcomes.push(error) },
    );
  },
);

siaTest(
  "cancellation during upload does not report an unknown pin",
  async ({ sia }) => {
    await withUpload(sia, async ({ access, actor }) => {
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "packed-add",
        stage: "beforeCommit",
      });
      const controller = new AbortController();
      const writing = uploadToSia(access, new File(["hello"], "document.bin"), {
        signal: controller.signal,
      });
      try {
        await hold.started();
        controller.abort();
      } finally {
        hold.release();
      }
      await expect(writing).rejects.toBeInstanceOf(SiaUploadCancelledError);
      expect(attempts(sia.mock, "pin")).toHaveLength(0);
    });
  },
);

siaTest(
  "an uncertain file ID blocks its account until that account clears it",
  async ({ sia }) => {
    const outcomes: SiaUploadUncertainError[] = [];
    await withUpload(
      sia,
      async ({ actor, replace, restore, uppy }) => {
        const file = uppy.getFiles()[0]!;
        const plugin = uppy.getPlugin("SiaUpload") as SiaUpload;
        sia.mock.mutationFaults.loseReply(
          { actor, operation: "pin" },
          { times: 1 },
        );
        await uppy.upload();
        expect(outcomes).toHaveLength(1);
        replace();
        await expect(plugin.clearUncertain(file.id)).resolves.toBe(false);
        expect((await uppy.retryAll())?.failed).toHaveLength(0);
        expect(attempts(sia.mock, "upload")).toHaveLength(2);
        restore();
        uppy.removeFile(file.id);
        uppy.addFile({ data: file.data!, name: file.name, type: file.type });
        await uppy.upload();
        expect(attempts(sia.mock, "upload")).toHaveLength(2);
        expect(outcomes).toHaveLength(1);
        await expect(plugin.clearUncertain(file.id)).resolves.toBe(true);
        await uppy.retryAll();
        expect(attempts(sia.mock, "upload")).toHaveLength(3);
      },
      { onUncertain: (_id, error) => outcomes.push(error) },
    );
  },
);

siaTest(
  "reconnecting the same account does not clear an unknown pin",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, restore, uppy }) => {
      sia.mock.mutationFaults.loseReply(
        { actor, operation: "pin" },
        { times: 1 },
      );
      await uppy.upload();
      restore();
      await uppy.retryAll();
      expect(attempts(sia.mock, "upload")).toHaveLength(1);
    });
  },
);

siaTest(
  "removing a file during pin suppresses late success",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const successes: string[] = [];
      uppy.on("upload-success", (file) => successes.push(file?.id ?? ""));
      const writing = uppy.upload();
      try {
        await hold.started();
        uppy.removeFile(uppy.getFiles()[0]!.id);
      } finally {
        hold.release();
      }
      await writing;
      expect(successes).toHaveLength(0);
      expect(attempts(sia.mock, "pin")).toHaveLength(1);
    });
  },
);

siaTest(
  "a batch does not start a second SDK write while the first is active",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      addSecond(uppy);
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "packed-add",
        stage: "beforeCommit",
      });
      const writing = uppy.upload();
      try {
        await hold.started();
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
      } finally {
        hold.release();
      }
      expect((await writing)?.failed).toHaveLength(0);
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      expect(attempts(sia.mock, "pin")).toHaveLength(2);
    });
  },
);

siaTest(
  "a removed packed file is not pinned or confused with its replacement",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      const queuedId = addSecond(uppy);
      const queued = uppy.getFile(queuedId);
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const successes: string[] = [];
      uppy.on("upload-success", (file) => successes.push(file?.name ?? ""));
      const writing = uppy.upload();
      try {
        await hold.started();
        uppy.removeFile(queuedId);
        expect(
          uppy.addFile({
            data: queued.data!,
            name: queued.name,
            type: queued.type,
          }),
        ).toBe(queuedId);
      } finally {
        hold.release();
      }
      await writing;
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      expect(attempts(sia.mock, "pin")).toHaveLength(1);
      expect(successes).toEqual(["document.bin"]);
      expect(uppy.getFile(queuedId)?.progress.uploadComplete).toBe(false);
      // The replacement's bytes went out with the first commit, so a later
      // attempt reports an uncertain write instead of storing the file twice.
      const retried = await uppy.upload();
      expect(retried?.failed).toHaveLength(1);
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      expect(successes).toEqual(["document.bin"]);
    });
  },
);

siaTest(
  "a queued file does not switch accounts after its batch starts",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, replace, uppy }) => {
      const queuedId = addSecond(uppy);
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const errors: { error: Error; file: string }[] = [];
      uppy.on("upload-error", (file, error) =>
        errors.push({ error, file: file?.name ?? "" }),
      );
      const writing = uppy.upload();
      try {
        await hold.started();
        replace();
      } finally {
        hold.release();
      }
      await writing;
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      // A session change aborts the batch, so the queued file never reports
      // success under the account that went away.
      expect(uppy.getFile(queuedId)?.progress.uploadComplete).toBe(false);
      expect(errors.some(({ file }) => file === "second.txt")).toBe(false);
    });
  },
);

siaTest(
  "a session change reports the file it stopped instead of hiding the error",
  async ({ sia }) => {
    await withUpload(
      sia,
      async ({ actor, replace, uppy }) => {
        const errors: Error[] = [];
        uppy.on("upload-error", (_file, error) => errors.push(error));
        const hold = sia.mock.mutationFaults.hold({
          actor,
          operation: "packed-add",
          stage: "beforeCommit",
        });
        const writing = uppy.upload();
        try {
          await hold.started();
          replace();
        } finally {
          hold.release();
        }
        const result = await writing;
        expect(result?.failed).toHaveLength(1);
        // The abort came from the account switch, so it is not a user cancel:
        // the app has to hear why the file never uploaded.
        expect(errors.map((error) => error.message)).toContain(
          "The Sia account changed during this upload batch",
        );
      },
      { subscribe: true },
    );
  },
);

siaTest(
  "a replacement file waits for its removed predecessor before uploading",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      const file = uppy.getFiles()[0]!;
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "packed-add",
        stage: "beforeCommit",
      });
      const successes: string[] = [];
      uppy.on("upload-success", (uploaded) =>
        successes.push(uploaded?.id ?? ""),
      );
      const original = uppy.upload();
      let replacement: ReturnType<typeof uppy.upload> | undefined;
      try {
        await hold.started();
        uppy.removeFile(file.id);
        expect(
          uppy.addFile({ data: file.data!, name: file.name, type: file.type }),
        ).toBe(file.id);
        replacement = uppy.upload();
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
      } finally {
        hold.release();
      }
      await Promise.all([original, replacement]);
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      expect(attempts(sia.mock, "pin")).toHaveLength(1);
      expect(successes).toEqual([file.id]);
    });
  },
);

siaTest(
  "a replacement file cannot retry while its old pin outcome is uncertain",
  async ({ sia }) => {
    const outcomes: (string | undefined)[] = [];
    await withUpload(
      sia,
      async ({ actor, uppy }) => {
        const file = uppy.getFiles()[0]!;
        const hold = sia.mock.mutationFaults.hold({
          actor,
          operation: "pin",
          stage: "beforeCommit",
        });
        const original = uppy.upload();
        const errors: Error[] = [];
        uppy.on("upload-error", (_file, error) => errors.push(error));
        let replacement: ReturnType<typeof uppy.upload> | undefined;
        try {
          await hold.started();
          uppy.removeFile(file.id);
          expect(
            uppy.addFile({
              data: file.data!,
              name: file.name,
              type: file.type,
            }),
          ).toBe(file.id);
          replacement = uppy.upload();
          expect(attempts(sia.mock, "upload")).toHaveLength(1);
        } finally {
          hold.release();
        }
        await Promise.all([original, replacement]);
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toBeTruthy();
        expect(errors[0]).toBeInstanceOf(SiaUploadUncertainError);
      },
      { onUncertain: (_id, error) => outcomes.push(error.objectId) },
    );
  },
);

siaTest(
  "cancel all does not pin the second packed file while the first pin drains",
  async ({ sia }) => {
    await withUpload(sia, async ({ actor, uppy }) => {
      addSecond(uppy);
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const writing = uppy.upload();
      try {
        await hold.started();
        expect(attempts(sia.mock, "upload")).toHaveLength(2);
        uppy.cancelAll();
      } finally {
        hold.release();
      }
      await writing;
      expect(attempts(sia.mock, "upload")).toHaveLength(2);
      expect(attempts(sia.mock, "pin")).toHaveLength(1);
    });
  },
);

siaTest(
  "account replacement during pin cannot publish the old object's success",
  async ({ sia }) => {
    const outcomes: SiaUploadUncertainError[] = [];
    await withUpload(
      sia,
      async ({ actor, replace, uppy }) => {
        const hold = sia.mock.mutationFaults.hold({
          actor,
          operation: "pin",
          stage: "beforeCommit",
        });
        const successes: string[] = [];
        const errors: Error[] = [];
        uppy.on("upload-success", (file) => successes.push(file?.id ?? ""));
        uppy.on("upload-error", (_file, error) => errors.push(error));
        const writing = uppy.upload();
        try {
          await hold.started();
          replace();
        } finally {
          hold.release();
        }
        await writing;
        expect(successes).toHaveLength(0);
        expect(errors).toHaveLength(0);
        expect(outcomes).toHaveLength(1);
        expect(attempts(sia.mock, "pin")).toHaveLength(1);
      },
      { onUncertain: (_id, error) => outcomes.push(error) },
    );
  },
);

siaTest(
  "cancel all during pin reports uncertainty without late success",
  async ({ sia }) => {
    const outcomes: {
      fileId: string;
      objectId: string | undefined;
      sessionId: string;
    }[] = [];
    await withUpload(
      sia,
      async ({ actor, uppy }) => {
        const fileId = uppy.getFiles()[0]!.id;
        const hold = sia.mock.mutationFaults.hold({
          actor,
          operation: "pin",
          stage: "beforeCommit",
        });
        const successes: string[] = [];
        uppy.on("upload-success", (file) => successes.push(file?.id ?? ""));
        const writing = uppy.upload();
        try {
          await hold.started();
          uppy.cancelAll();
        } finally {
          hold.release();
        }
        await writing;
        expect(successes).toHaveLength(0);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({ fileId, sessionId: "account-1" });
        expect(outcomes[0]?.objectId).toBeTruthy();
        expect(attempts(sia.mock, "upload")).toHaveLength(1);
      },
      {
        onUncertain: (fileId, error, sessionId) =>
          outcomes.push({ fileId, objectId: error.objectId, sessionId }),
      },
    );
  },
);

siaTest(
  "metadata reaches the pinned object without entering Uppy state",
  async ({ sia }) => {
    await withUpload(
      sia,
      async ({ uppy }) => {
        expect((await uppy.upload())?.failed).toHaveLength(0);
        const file = uppy.getFiles()[0]!;
        expect(file.meta).not.toHaveProperty("metadata");
        expect(file.meta).not.toHaveProperty("appKey");
        const reader = sia.mock.reader({
          access: sia.ownerAccess,
          as: sia.mock.actor("metadata reader"),
        });
        try {
          expect(
            (await reader.object(file.response!.body!.objectId)).metadata,
          ).toEqual(Uint8Array.of(1, 2, 3));
        } finally {
          await reader.close();
        }
      },
      { metadata: () => Uint8Array.of(1, 2, 3) },
    );
  },
);

siaTest(
  "an empty file is rejected before Sia starts an upload",
  async ({ sia }) => {
    await withUpload(sia, async ({ access }) => {
      await expect(
        uploadToSia(access, new File([], "empty.txt")),
      ).rejects.toThrow("Empty files");
      expect(attempts(sia.mock, "upload")).toHaveLength(0);
    });
  },
);

siaTest(
  "the shared account drains an upload and other work before disconnect",
  async ({ sia }) => {
    const actor = sia.mock.actor("shared uploader");
    const sdk = packedAdapter(sia, actor);
    let disposed = 0;
    const adapter: SiaAccessAdapter<SiaSession> = {
      begin() {
        return Promise.reject(new Error("not used"));
      },
      generateRecoveryPhrase() {
        return Promise.resolve("not used");
      },
      reconnect() {
        return Promise.resolve({
          dispose: () => {
            disposed++;
          },
          exportAppKey: () => new Uint8Array(32),
          value: sdk as unknown as SiaSession,
        });
      },
      validateRecoveryPhrase() {
        return Promise.resolve(PhraseValidation.Valid);
      },
    };
    const access = createSiaAccess({
      adapter,
      application: {
        appId: "a".repeat(64),
        description: "",
        name: "app",
        serviceUrl: "https://app/",
      },
      credentials: {
        read: () => Promise.resolve(new Uint8Array(32)),
        remove: () => Promise.resolve(),
        write: () => Promise.resolve(),
      },
      indexerUrl: "https://indexer/",
    });
    const uppy = new Uppy<Meta, SiaUploadBody>();
    try {
      expect((await access.reconnect()).kind).toBe(AccessOutcome.Ready);
      uppy.use(SiaUpload, { access });
      uppy.addFile({
        data: new File(["hello"], "document.bin"),
        name: "document.bin",
        type: "application/octet-stream",
      });
      const hold = sia.mock.mutationFaults.hold({
        actor,
        operation: "pin",
        stage: "beforeCommit",
      });
      const writing = uppy.upload();
      let closing: ReturnType<typeof access.disconnect> | undefined;
      try {
        await hold.started();
        expect(
          await access.withSession((shared) => {
            const key = shared.appKey();
            try {
              return key.publicKey();
            } finally {
              key.free();
            }
          }),
        ).toMatch(/^ed25519:/);
        closing = access.disconnect();
        expect(disposed).toBe(0);
        await expect(access.withSession(() => 1)).rejects.toThrow();
      } finally {
        hold.release();
      }
      await writing;
      await closing;
      expect(disposed).toBe(1);
      // The pin the mock accepted still owns a stored object; disconnecting
      // after it lands must not delete or duplicate it.
      expect(
        sia.mock.history().filter((row) => row.operation === "delete"),
      ).toHaveLength(0);
      expect(attempts(sia.mock, "upload")).toHaveLength(1);
    } finally {
      uppy.destroy();
      await access.dispose();
      await sdk.close();
    }
  },
);

siaTest(
  "two files whose combined size exceeds one group report their own group's progress",
  async ({ sia }) => {
    await withUpload(
      sia,
      async ({ uppy }) => {
        const first = uppy.getFiles()[0]!;
        addSecond(uppy);
        const totals = new Map<string, Set<number>>();
        uppy.on("upload-progress", (current, event) => {
          const name = current?.name ?? "";
          if (event.bytesTotal === null) return;
          const seen = totals.get(name) ?? new Set<number>();
          seen.add(event.bytesTotal);
          totals.set(name, seen);
        });
        const successes: string[] = [];
        uppy.on("upload-success", (current) =>
          successes.push(current?.name ?? ""),
        );
        const result = await uppy.upload();
        expect(result?.failed).toHaveLength(0);
        expect(successes.sort()).toEqual(["document.bin", "second.txt"]);
        // Each file is carried by its own commit, so each total is its own.
        expect([...totals.keys()].sort()).toEqual([
          "document.bin",
          "second.txt",
        ]);
        expect(attempts(sia.mock, "upload")).toHaveLength(2);
        expect(totals.get(first.name)?.size).toBe(1);
        expect(totals.get("second.txt")?.size).toBe(1);
      },
      { pool: { groupBytes: 1 } },
    );
  },
);
