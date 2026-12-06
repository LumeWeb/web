/** Checks the built entry from outside the source tree. */
import assert from "node:assert/strict";
import { test } from "node:test";

const pool = await import("../dist/index.js");

test("the built package exports what the plan promises", () => {
  const expected = [
    "DATA_SHARDS",
    "DEFAULT_GROUP_BYTES",
    "OPTIMAL_DATA_BYTES",
    "PARITY_SHARDS",
    "SECTOR_BYTES",
    "SLAB_BYTES",
    "checkSourceSize",
    "commitPeakBytes",
    "countedSource",
    "createWritePool",
    "planUploadGroups",
    "probeFloor",
    "readDeviceSignals",
    "runUploadBatch",
    "writeBudget",
  ];
  for (const name of expected) assert.ok(name in pool, name + " is exported");
});

test("the built package answers a budget without a browser", () => {
  const signals = pool.readDeviceSignals({
    navigator: { deviceMemory: 8, hardwareConcurrency: 4 },
  });
  const budget = pool.writeBudget(signals, { slabBytes: pool.SLAB_BYTES });
  assert.equal(budget.commits, 2);
  assert.equal(budget.slabDepth, 1);
});

test("a package with no runtime dependency imports nothing else", async () => {
  const manifest = JSON.parse(
    await (
      await import("node:fs/promises")
    ).readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.dependencies, undefined);
});
