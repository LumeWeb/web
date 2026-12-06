/** A permit pool hands out exactly what the caller allows, in asking order. */
import { expect, it } from "vitest";
import { createWritePool } from "../src/pool.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it("refuses a limit that is not a finite number", async () => {
  const permit = createWritePool(() => Number.NaN);
  await expect(permit(() => Promise.resolve(1))).rejects.toThrow(
    /finite number/,
  );
  await expect(
    createWritePool(() => Number.POSITIVE_INFINITY)(() => Promise.resolve(1)),
  ).rejects.toThrow(/finite number/);
});

it("runs no more work at once than the limit allows", async () => {
  const permit = createWritePool(() => 2);
  let running = 0;
  let most = 0;
  const release = deferred();
  const work = async () => {
    running++;
    most = Math.max(most, running);
    await release.promise;
    running--;
  };
  const all = Promise.all([permit(work), permit(work), permit(work)]);
  await Promise.resolve();
  expect(most).toBe(2);
  release.resolve();
  await all;
  expect(most).toBe(2);
});

it("serves waiters in the order they asked", async () => {
  const permit = createWritePool(() => 1);
  const release = deferred();
  const order: string[] = [];
  const first = permit(async () => {
    order.push("first");
    await release.promise;
  });
  const second = permit(() => {
    order.push("second");
    return Promise.resolve();
  });
  const third = permit(() => {
    order.push("third");
    return Promise.resolve();
  });
  release.resolve();
  await Promise.all([first, second, third]);
  expect(order).toEqual(["first", "second", "third"]);
});

it("a caller that arrives while a waiter resumes still waits its turn", async () => {
  const permit = createWritePool(() => 1);
  const release = deferred();
  const order: string[] = [];
  const running = permit(async () => {
    await release.promise;
  });
  const waiting = permit(() => {
    order.push("waiting");
    return Promise.resolve();
  });
  // Let the pool hand the permit to the waiter, which has not resumed yet.
  release.resolve();
  const late = permit(() => {
    order.push("late");
    return Promise.resolve();
  });
  await Promise.all([running, waiting, late]);
  expect(order).toEqual(["waiting", "late"]);
});

it("a rejected item frees its permit", async () => {
  const permit = createWritePool(() => 1);
  await expect(
    permit(() => Promise.reject(new Error("refused"))),
  ).rejects.toThrow("refused");
  await expect(permit(() => Promise.resolve("next"))).resolves.toBe("next");
});

it("reads the limit on every acquisition", async () => {
  let limit = 1;
  const permit = createWritePool(() => limit);
  const release = deferred();
  const running = permit(() => release.promise);
  limit = 2;
  let started = false;
  const second = permit(() => {
    started = true;
    return Promise.resolve();
  });
  await Promise.resolve();
  expect(started).toBe(true);
  release.resolve();
  await Promise.all([running, second]);
});
