import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { drainGroup, killGroup } from "../shell-process-group.ts";

const root = process.env.RUNNER_TEMP ?? "/work/tmp/bash-web-climb-subst";
await mkdir(root, { recursive: true });

async function waitFor<T>(
  check: () => T | null | undefined | Promise<T | null | undefined>,
  message: string,
  timeout = 10000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, message);
    await delay(5);
  }
}

type OwnerMessage = string | { kind: string; pid?: number };

interface FixtureOwner {
  groups: Set<number>;
  messages: OwnerMessage[];
  stderr: Buffer[];
  child?: ChildProcess;
  closed?: Promise<[number | null, NodeJS.Signals | null]>;
  scratch?: string;
  start: (body: string, env: NodeJS.ProcessEnv) => ChildProcess;
  message: (kind: string, timeout?: number) => Promise<OwnerMessage>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function ownerClosed(owner: FixtureOwner) {
  const closed = owner.closed;
  assert.ok(closed);
  return closed;
}

function ownerMessage(value: unknown): OwnerMessage {
  if (typeof value === "string") return value;
  if (!isRecord(value) || typeof value.kind !== "string") throw new Error("Invalid child message");
  if (value.pid !== undefined && typeof value.pid !== "number")
    throw new Error("Invalid child pid");
  return { kind: value.kind, pid: value.pid };
}

function fixtureOwner(t: TestContext): FixtureOwner {
  const owner: FixtureOwner = {
    groups: new Set(),
    messages: [],
    stderr: [],
    start(body, env) {
      const script = `
      (async () => {
        try {
          ${body}
          await import(${JSON.stringify(new URL("./bash-compat.ts", import.meta.url).href)});
        } finally {
          process.disconnect?.();
        }
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `;
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, ...env, BASH_COMPAT_SCRATCH: owner.scratch },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      owner.child = child;
      owner.closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
      assert.ok(child.stderr);
      child.stderr.on("data", (chunk: Buffer) => owner.stderr.push(chunk));
      child.on("message", (value: unknown) => {
        const message = ownerMessage(value);
        owner.messages.push(message);
        if (typeof message !== "string" && message.kind === "deferred" && message.pid !== undefined)
          owner.groups.add(message.pid);
      });
      return child;
    },
    message: (kind, timeout) =>
      waitFor(
        () =>
          owner.messages.find(
            (value) => value === kind || (typeof value !== "string" && value.kind === kind),
          ),
        `missing ${kind} message: ${Buffer.concat(owner.stderr)}`,
        timeout,
      ),
  };
  // No pre-existing children or scratch belong to this fixture. Register teardown before setup.
  t.after(async () => {
    const child = owner.child;
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        if (child.connected) child.send("release", () => {});
        child.kill("SIGTERM");
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      try {
        await owner.closed;
      } finally {
        clearTimeout(timer);
      }
    }
    for (const pid of owner.groups) killGroup(pid, "SIGKILL");
    for (const pid of owner.groups) await drainGroup(pid);
    if (owner.scratch) await rm(owner.scratch, { recursive: true, force: true });
  });
  return owner;
}

test("live capture cancellation holds owned groups until they stop", async (t) => {
  const owner = fixtureOwner(t);
  const scratch = await mkdtemp(resolve(root, "compat-cleanup-live-"));
  owner.scratch = scratch;
  const fixture = resolve(scratch, "crates/bashkit/tests/spec_cases/bash");
  await mkdir(fixture, { recursive: true });
  await writeFile(
    resolve(fixture, "delayed.test.sh"),
    '### delayed owned group\nsleep 30 & printf ready > "$TMP/live"; wait\n',
  );
  const child = owner.start(
    `
    const signal = process.kill;
    const groups = new Set();
    let released = false;
    process.kill = (pid, kind) => {
      if (!released && pid < 0 && kind === "SIGKILL") {
        groups.add(pid);
        process.send?.({kind: "deferred", pid: -pid});
        return true;
      }
      return signal(pid, kind);
    };
    process.on("message", (message) => {
      if (message !== "release") return;
      released = true;
      for (const pid of groups) {
        try { signal(pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    });
  `,
    {
      BASH_COMPAT_MODE: "live",
      BASH_COMPAT_ENGINES: "own-shell",
      BASH_COMPAT_SKIP_BUILD: "1",
      BASH_COMPAT_CORPORA: "bashkit-suite",
      BASH_COMPAT_BASHKIT_DIR: scratch,
      BASH_COMPAT_BASH: "/usr/bin/bash",
      BASH_COMPAT_JOBS: "1",
      BASH_COMPAT_TIMEOUT_MS: "10000",
    },
  );
  const marker = await waitFor(async () => {
    for (const name of await readdir(scratch)) {
      if (!name.startsWith("bash-web-compat-")) continue;
      for (const childName of await readdir(resolve(scratch, name))) {
        if (!childName.startsWith("bash-")) continue;
        const candidate = resolve(scratch, name, childName, "tmp", "live");
        if ((await readFile(candidate, "utf8").catch(() => "")) === "ready") return candidate;
      }
    }
    return null;
  }, "live compatibility capture did not start");
  child.kill("SIGTERM");
  await owner.message("deferred");
  await delay(50);
  assert.equal(child.exitCode, null, "SIGTERM exited before the owned group stopped");
  assert.equal(await readFile(marker, "utf8"), "ready");
  child.send("release");
  const [status] = await ownerClosed(owner);
  assert.equal(status, 143, Buffer.concat(owner.stderr).toString());
  assert.deepEqual(await readdir(scratch), ["crates"]);
});

async function workerLifetime(t: TestContext, mode: "frozen" | "live", bypassInterception = false) {
  const owner = fixtureOwner(t);
  const scratch = await mkdtemp(resolve(root, `compat-cleanup-${mode}-`));
  owner.scratch = scratch;
  if (mode === "live") {
    const fixture = resolve(scratch, "crates/bashkit/tests/spec_cases/bash");
    await mkdir(fixture, { recursive: true });
    await writeFile(resolve(fixture, "ready.test.sh"), "### ready\nprintf ready\n");
  }
  const wasm = resolve(scratch, "sleep.wasm");
  // Valid finite WASI/browser stand-in. Dispatch is held below, so no guest code executes:
  // this control exercises the shipped entrypoint and real worker lifetime, not shell semantics.
  const bytes = Buffer.from(
    "0061736d0100000001090260000060017f017f0211010762726f7773657205736c656570000103020100050401010101071302065f73746172740000066d656d6f727902000a0b01090041b0ea0110001a0b",
    "hex",
  );
  assert.equal(WebAssembly.validate(bytes), true);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    browser: { sleep: () => 0 },
  });
  const memory = instance.exports.memory;
  assert.ok(memory instanceof WebAssembly.Memory);
  assert.throws(() => memory.grow(1), RangeError);
  await writeFile(wasm, bytes);
  const child = owner.start(
    `
    const { Worker } = await import("node:worker_threads");
    const terminate = Worker.prototype.terminate;
    const postMessage = Worker.prototype.postMessage;
    const pending = [];
    let running = false;
    let released = false;
    Worker.prototype.terminate = function () {
      if (released) return terminate.call(this);
      process.send?.("terminate");
      return new Promise((resolve) => pending.push(() => terminate.call(this).then(resolve)));
    };
    Worker.prototype.postMessage = function (...args) {
      if (!running && args[0]?.id === 1) {
        if (${bypassInterception}) {
          process.send?.("bypassed");
          return postMessage.apply(this, args);
        }
        running = true;
        process.send?.("running");
        return;
      }
      return postMessage.apply(this, args);
    };
    process.on("message", (message) => {
      if (message !== "release") return;
      released = true;
      for (const resume of pending.splice(0)) resume();
    });
  `,
    {
      BASH_COMPAT_MODE: mode,
      BASH_COMPAT_CORPORA: mode === "live" ? "bashkit-suite" : undefined,
      BASH_COMPAT_BASHKIT_DIR: scratch,
      BASH_COMPAT_BASH: "/usr/bin/bash",
      BASH_COMPAT_ENGINES: "own-shell",
      BASH_COMPAT_SKIP_BUILD: "1",
      BASH_COMPAT_RECORD: "1",
      BASH_COMPAT_SHELL_WASM: wasm,
      BASH_COMPAT_JOBS: "1",
      BASH_COMPAT_TIMEOUT_MS: "10000",
    },
  );
  // The body above runs before importing the production entrypoint. Require a
  // real dispatch observation, not just a live process or a termination call.
  if (bypassInterception) await owner.message("bypassed");
  await owner.message("running", bypassInterception ? 100 : 10000);
  const directory = (await readdir(scratch)).find((name) => name.startsWith("bash-web-compat-"));
  assert.ok(directory);
  child.kill("SIGTERM");
  await owner.message("terminate");
  await delay(50);
  assert.equal(child.exitCode, null, "SIGTERM exited before worker termination completed");
  assert.ok(await readdir(resolve(scratch, directory)));
  child.send("release");
  const [status] = await ownerClosed(owner);
  assert.equal(status, 143, Buffer.concat(owner.stderr).toString());
  assert.deepEqual(
    (await readdir(scratch)).toSorted(),
    mode === "live" ? ["crates", "sleep.wasm"] : ["sleep.wasm"],
  );
}

for (const mode of ["frozen", "live"] as const) {
  test(`${mode} replay awaits worker termination before removing scratch`, (t) =>
    workerLifetime(t, mode));
}

test("worker cleanup observation rejects a bypassed dispatch interceptor", async (t) => {
  await assert.rejects(workerLifetime(t, "frozen", true), /missing running message/);
});

test("record-only frozen cancellation during oracle loading starts no build or worker", async (t) => {
  const owner = fixtureOwner(t);
  const scratch = await mkdtemp(resolve(root, "compat-cleanup-loading-"));
  owner.scratch = scratch;
  const child = owner.start(
    `
    const fs = await import("node:fs/promises");
    const threads = await import("node:worker_threads");
    const processes = await import("node:child_process");
    const { syncBuiltinESMExports } = await import("node:module");
    const execFileSync = processes.default.execFileSync;
    const readFile = fs.default.readFile;
    let held = false;
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    fs.default.readFile = async function (path, ...args) {
      const result = await readFile(path, ...args);
      if (!held && String(path).endsWith("/docs/evidence/own-shell-oracle.json")) {
        held = true;
        process.send?.("reading");
        await released;
      }
      return result;
    };
    // Dispatch spies only: keep build enabled so removing the pre-build guard fails this control.
    // No fake teardown or guest execution substitutes for production.
    processes.default.execFileSync = function (command, ...args) {
      if (command === "cargo") throw Error("build started after cancellation");
      return execFileSync(command, ...args);
    };
    threads.default.Worker = class {
      constructor() { throw Error("worker created after cancellation"); }
    };
    syncBuiltinESMExports();
    process.on("message", (message) => { if (message === "release") release(); });
  `,
    {
      BASH_COMPAT_MODE: "frozen",
      BASH_COMPAT_CORPORA: undefined,
      BASH_COMPAT_ENGINES: "own-shell",
      BASH_COMPAT_SKIP_BUILD: "0",
      BASH_COMPAT_RECORD: "1",
      BASH_COMPAT_JOBS: "1",
      BASH_COMPAT_TIMEOUT_MS: "10000",
    },
  );
  await owner.message("reading");
  child.kill("SIGTERM");
  await delay(50);
  assert.equal(child.exitCode, null, "entrypoint abandoned its outstanding oracle read");
  child.send("release");
  const [status] = await ownerClosed(owner);
  assert.equal(status, 143, Buffer.concat(owner.stderr).toString());
  assert.deepEqual(await readdir(scratch), []);
});
