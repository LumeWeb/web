/** Groups are filled by size, so small files share slabs instead of each paying for one. */
import { expect, it } from "vitest";
import { planUploadGroups } from "../src/groups.ts";

const SLAB = 40 * 1024 ** 2;

function file(id: string, size: number) {
  return { id, size };
}

it("fills one group with files that fit in a slab", () => {
  const groups = planUploadGroups(
    [file("a", 1000), file("b", 2000), file("c", 3000)],
    { maxBytes: SLAB, maxItems: 100 },
  );
  expect(groups).toEqual([
    { bytes: 6000, items: [file("a", 1000), file("b", 2000), file("c", 3000)] },
  ]);
});

it("opens another group when the payload is full", () => {
  const groups = planUploadGroups(
    [file("a", SLAB), file("b", 1), file("c", 1)],
    { maxBytes: SLAB, maxItems: 100 },
  );
  expect(groups).toEqual([
    { bytes: SLAB, items: [file("a", SLAB)] },
    { bytes: 2, items: [file("b", 1), file("c", 1)] },
  ]);
});

it("puts a file larger than a group in a group of its own", () => {
  const groups = planUploadGroups(
    [file("large", SLAB * 2), file("small", 10)],
    { maxBytes: SLAB, maxItems: 100 },
  );
  expect(groups).toHaveLength(2);
  expect(groups.find((group) => group.items[0]?.id === "large")?.items).toEqual(
    [file("large", SLAB * 2)],
  );
});

it("respects the item limit", () => {
  const items = Array.from({ length: 5 }, (_, index) => file(String(index), 1));
  const groups = planUploadGroups(items, { maxBytes: SLAB, maxItems: 2 });
  expect(groups.map((group) => group.items.length)).toEqual([2, 2, 1]);
});

it("keeps an empty file in its own group", () => {
  const groups = planUploadGroups([file("empty", 0), file("a", 10)], {
    maxBytes: SLAB,
    maxItems: 100,
  });
  expect(groups).toEqual([
    { bytes: 10, items: [file("a", 10)] },
    { bytes: 0, items: [file("empty", 0)] },
  ]);
});

it("plans the same groups whatever order the files arrive in", () => {
  const items = [file("a", 3), file("b", 7), file("c", SLAB), file("d", 1)];
  const limits = { maxBytes: SLAB, maxItems: 100 };
  const forward = planUploadGroups(items, limits);
  const backward = planUploadGroups([...items].reverse(), limits);
  expect(backward).toEqual(forward);
});

it("refuses a size that cannot be packed", () => {
  expect(() =>
    planUploadGroups([file("bad", Number.NaN)], {
      maxBytes: SLAB,
      maxItems: 10,
    }),
  ).toThrow("Item size is unusable for bad");
});
