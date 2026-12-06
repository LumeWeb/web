/** Runs the budget against the signals a browser reports, including silence. */
import { expect, it } from "vitest";
import { SLAB_BYTES } from "../src/geometry.ts";
import {
  type DeviceSignals,
  probeFloor,
  readDeviceSignals,
  writeBudget,
} from "../src/budget.ts";

const GIB = 1024 ** 3;
const GEOMETRY = { slabBytes: SLAB_BYTES };

function signals(overrides: Partial<DeviceSignals> = {}): DeviceSignals {
  return {
    cores: 8,
    memoryBytes: 8 * GIB,
    saveData: false,
    visible: true,
    ...overrides,
  };
}

it("reads the figures a browser reports and leaves the rest unknown", () => {
  const reported = readDeviceSignals({
    document: { visibilityState: "visible" },
    navigator: {
      connection: { saveData: true },
      deviceMemory: 8,
      hardwareConcurrency: 4,
    },
  });
  expect(reported).toEqual({
    cores: 4,
    memoryBytes: 8 * GIB,
    saveData: true,
    visible: true,
  });

  const silent = readDeviceSignals({});
  expect(silent).toEqual({
    cores: 1,
    saveData: false,
    visible: true,
  });
});

it("a hidden tab is reported as hidden", () => {
  expect(
    readDeviceSignals({ document: { visibilityState: "hidden" } }).visible,
  ).toBe(false);
});

it("an 8 GiB device runs two commits with one slab of depth", () => {
  expect(writeBudget(signals(), GEOMETRY)).toEqual({
    bufferBytes: 512 * 1024 ** 2,
    commits: 2,
    overBudget: false,
    slabDepth: 1,
  });
});

it("a device that reports no memory is read as 4 GiB and one commit", () => {
  const { memoryBytes: _absent, ...silent } = signals();
  expect(writeBudget(silent, GEOMETRY)).toEqual({
    bufferBytes: 256 * 1024 ** 2,
    commits: 1,
    overBudget: false,
    slabDepth: 1,
  });
});

it("a large device stops at three commits", () => {
  expect(
    writeBudget(signals({ memoryBytes: 16 * GIB }), GEOMETRY),
  ).toMatchObject({ commits: 3, slabDepth: 1 });
});

it("a hidden or data-saving device still runs the commits it can hold", () => {
  const throttled = writeBudget(
    signals({ saveData: true, visible: false }),
    GEOMETRY,
  );
  expect(throttled.commits).toBeGreaterThanOrEqual(1);
});

it("a ceiling below one commit reports the conflict and keeps one commit", () => {
  expect(
    writeBudget(signals(), { ...GEOMETRY, ceilingBytes: 100 * 1024 ** 2 }),
  ).toEqual({
    bufferBytes: 100 * 1024 ** 2,
    commits: 1,
    overBudget: true,
    slabDepth: 1,
  });
});

it("slab depth stays between one and five as memory grows", () => {
  for (const gib of [1, 2, 4, 8, 16, 32, 64]) {
    const budget = writeBudget(signals({ memoryBytes: gib * GIB }), GEOMETRY);
    expect(budget.slabDepth).toBeGreaterThanOrEqual(1);
    expect(budget.slabDepth).toBeLessThanOrEqual(5);
    expect(budget.commits).toBeGreaterThanOrEqual(1);
    expect(budget.commits).toBeLessThanOrEqual(3);
  }
});

it("a raised floor is used only after the allocator proves the bytes", () => {
  const floorBytes = probeFloor(() => true, 2 * SLAB_BYTES * 2);
  expect(floorBytes).toBe(480 * 1024 ** 2);
  expect(probeFloor(() => false, 2 * SLAB_BYTES * 2)).toBeUndefined();

  const { memoryBytes: _absent, ...silent } = signals();
  expect(
    writeBudget(silent, { ...GEOMETRY, floorBytes: floorBytes! }),
  ).toMatchObject({ commits: 2 });
});
