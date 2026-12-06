// Runs the firefox playback suite one spec file per vitest invocation.
//
// Firefox's content process segfaults after an unpredictable number of files in
// one browser, and the file it dies on moves between runs, so a single
// invocation loses the rest of the run. A fresh browser per file keeps the loss
// to the file that crashed, which the retry below re-runs in a fresh browser.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const PROJECT = "playback (firefox)";
const CRASH_MARKERS = ["page crashed", "VITEST_BROWSER_CONNECTION_CLOSED"];

function specFiles() {
  const dir = path.join(import.meta.dirname, "..", "src", "__tests__");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".spec.ts") && !name.endsWith(".declarations.spec.ts"))
    .sort()
    .map((name) => path.join(dir, name));
}

function shardOf(argv, total) {
  const arg = argv.find((value) => value.startsWith("--shard="));
  if (!arg) return [1, 1];
  const [index, count] = arg.slice("--shard=".length).split("/").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) {
    throw new Error(`Invalid --shard value: ${arg}`);
  }
  return [index, count];
}

function run(file) {
  const result = spawnSync(
    "pnpm",
    ["exec", "vitest", "run", "--project", PROJECT, file],
    { encoding: "utf8" },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const crashed = CRASH_MARKERS.some((marker) => output.includes(marker));
  return { crashed, output, status: result.status ?? 1 };
}

const [index, count] = shardOf(process.argv.slice(2), specFiles().length);
const files = specFiles().filter((_, position) => position % count === index - 1);
const failures = [];

const ATTEMPTS = 3;

for (const file of files) {
  const name = path.basename(file);
  let attempt = run(file);
  for (let remaining = ATTEMPTS - 1; attempt.status !== 0 && attempt.crashed && remaining > 0; remaining -= 1) {
    process.stdout.write(`${name}: page crashed, running it again in a fresh browser\n`);
    attempt = run(file);
  }
  if (attempt.status !== 0) {
    process.stdout.write(attempt.output);
    failures.push(name);
  } else {
    process.stdout.write(`${name}: passed\n`);
  }
}

if (failures.length > 0) {
  process.stderr.write(`\n${failures.length} of ${files.length} files failed: ${failures.join(", ")}\n`);
  process.exit(1);
}

process.stdout.write(`\n${files.length} files passed\n`);
