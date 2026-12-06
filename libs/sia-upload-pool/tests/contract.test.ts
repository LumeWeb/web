/** The slab figures are Sia's, so a change here is a change to what the package promises. */
import { expect, it } from "vitest";
import {
  commitPeakBytes,
  DATA_SHARDS,
  DEFAULT_GROUP_BYTES,
  OPTIMAL_DATA_BYTES,
  PARITY_SHARDS,
  SECTOR_BYTES,
  SLAB_BYTES,
} from "../src/index.ts";

it("states Sia's slab geometry", () => {
  expect(SECTOR_BYTES).toBe(4 * 1024 * 1024);
  expect(DATA_SHARDS).toBe(10);
  expect(PARITY_SHARDS).toBe(20);
  expect(DATA_SHARDS + PARITY_SHARDS).toBe(30);
  expect(OPTIMAL_DATA_BYTES).toBe(40 * 1024 * 1024);
  expect(SLAB_BYTES).toBe(120 * 1024 * 1024);
  expect(DEFAULT_GROUP_BYTES).toBe(OPTIMAL_DATA_BYTES * 4);
});

it("counts one commit as the slab it fills plus the one uploading", () => {
  expect(commitPeakBytes(1)).toBe(2 * SLAB_BYTES);
  expect(commitPeakBytes(3)).toBe(4 * SLAB_BYTES);
  expect(commitPeakBytes(0)).toBe(2 * SLAB_BYTES);
});
