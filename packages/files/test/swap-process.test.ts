import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashYaml, type SwapResult } from "../src/index.js";

/**
 * Patch the child's fs builtins before loading the files package. Both writers
 * stop at guard acquisition on the fixed implementation, or immediately before
 * the unguarded staging rename on the old one. The parent releases them only
 * after both have arrived. The first guard owner then waits until the other
 * writer has been excluded before it may rename, making guard-entry contention
 * deterministic instead of relying on native rename timing.
 */
const BARRIER_WRITER = String.raw`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const [filesEntry, target, barrier, writer] = process.argv.slice(1);
const guard = join(dirname(target), "." + basename(target) + ".tmp-0-0");
const go = join(barrier, "go");
const release = join(barrier, "release");
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const originalOpen = fs.openSync;
const originalRename = fs.renameSync;
let guardSeen = false;
let barrierEntered = false;

function enterBarrier() {
  if (barrierEntered) return;
  barrierEntered = true;
  fs.writeFileSync(join(barrier, writer + ".ready"), writer);
  while (!fs.existsSync(go)) Atomics.wait(sleeper, 0, 0, 1);
}

fs.openSync = (path, ...args) => {
  if (String(path) !== guard) return originalOpen(path, ...args);
  guardSeen = true;
  enterBarrier();
  try {
    const fd = originalOpen(path, ...args);
    fs.writeFileSync(join(barrier, writer + ".acquired"), writer);
    while (!fs.existsSync(release)) Atomics.wait(sleeper, 0, 0, 1);
    return fd;
  } catch (error) {
    if (error?.code === "EEXIST") {
      fs.writeFileSync(join(barrier, writer + ".blocked"), writer);
    }
    throw error;
  }
};
fs.renameSync = (source, staged) => {
  if (String(source) === target && basename(String(staged)).includes(".aside-") && !guardSeen) {
    enterBarrier();
  }
  return originalRename(source, staged);
};
syncBuiltinESMExports();

try {
  const { compareAndSwapFileSync, hashYaml } = await import(filesEntry);
  const result = compareAndSwapFileSync(target, writer, hashYaml("base"));
  process.stdout.write(JSON.stringify({ writer, result }));
} catch (error) {
  process.stdout.write(JSON.stringify({
    writer,
    error: { code: error?.code, message: error?.message },
  }));
  process.exitCode = 1;
}
`;

interface WriterRun {
  writer: string;
  child: ReturnType<typeof spawn>;
  stdout: string;
  stderr: string;
  done: Promise<number | null>;
}

interface WriterOutcome {
  writer: string;
  result?: SwapResult;
  error?: { code?: string; message?: string };
}

let dir: string;
let target: string;
let barrier: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mechflow-swap-process-"));
  target = join(dir, "model.yaml");
  barrier = join(dir, "barrier");
  mkdirSync(barrier);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("cross-process compare-and-swap", () => {
  it.skipIf(process.platform !== "win32")(
    "lets exactly one writer win when both enter staging together",
    async () => {
      writeFileSync(target, "base");
      const filesEntry = new URL("../dist/index.js", import.meta.url).href;
      const writers: WriterRun[] = ["first", "second"].map((writer) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", BARRIER_WRITER, filesEntry, target, barrier, writer],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const run: WriterRun = {
          writer,
          child,
          stdout: "",
          stderr: "",
          done: once(child, "close").then(([code]) => code as number | null),
        };
        child.stdout.on("data", (chunk) => (run.stdout += chunk));
        child.stderr.on("data", (chunk) => (run.stderr += chunk));
        return run;
      });

      try {
        await withTimeout(
          (async () => {
            while (!writers.every(({ writer }) => existsSync(join(barrier, `${writer}.ready`)))) {
              const exited = writers.find(
                ({ child }) => child.exitCode !== null || child.signalCode !== null,
              );
              if (exited)
                throw new Error(`${exited.writer} exited before the barrier: ${exited.stderr}`);
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          })(),
          5_000,
        );
        writeFileSync(join(barrier, "go"), "go");

        let contended = false;
        await withTimeout(
          (async () => {
            while (!contended) {
              const owner = writers.find(({ writer }) =>
                existsSync(join(barrier, `${writer}.acquired`)),
              );
              const excluded = writers.find(({ writer }) =>
                existsSync(join(barrier, `${writer}.blocked`)),
              );
              contended =
                owner !== undefined && excluded !== undefined && owner.writer !== excluded.writer;
              if (
                contended ||
                writers.every(({ child }) => child.exitCode !== null || child.signalCode !== null)
              ) {
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          })(),
          5_000,
        );
        expect(
          contended,
          `writers did not contend for the guard:\n${writers.map(({ stdout, stderr }) => `${stdout}\n${stderr}`).join("\n")}`,
        ).toBe(true);
        writeFileSync(join(barrier, "release"), "release");

        const exitCodes = await withTimeout(Promise.all(writers.map(({ done }) => done)), 5_000);
        const outcomes = writers.map(({ stdout }) => JSON.parse(stdout) as WriterOutcome);
        expect(outcomes.map(({ error }) => error)).toEqual([undefined, undefined]);
        expect(
          exitCodes,
          writers.map(({ writer, stderr }) => `${writer}: ${stderr}`).join("\n"),
        ).toEqual([0, 0]);

        const successful = outcomes.filter(({ result }) => result?.ok);
        const failed = outcomes.filter(({ result }) => result && !result.ok);
        expect(successful).toHaveLength(1);
        expect(failed).toHaveLength(1);
        const winner = successful[0]!;
        const loser = failed[0]!;
        expect(winner.result).toEqual({ ok: true, hash: hashYaml(winner.writer) });
        expect(loser.result).toEqual({
          ok: false,
          hash: hashYaml(winner.writer),
          current: winner.writer,
        });
        expect(readFileSync(target, "utf8")).toBe(winner.writer);

        rmSync(barrier, { recursive: true });
        // Includes temp files, staged models, and the delete-on-close guard.
        expect(readdirSync(dir)).toEqual(["model.yaml"]);
      } finally {
        if (existsSync(barrier)) {
          if (!existsSync(join(barrier, "go"))) writeFileSync(join(barrier, "go"), "go");
          if (!existsSync(join(barrier, "release")))
            writeFileSync(join(barrier, "release"), "release");
        }
        for (const { child } of writers) {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
        await Promise.all(writers.map(({ done }) => done));
      }
    },
    15_000,
  );
});
