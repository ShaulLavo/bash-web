import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  createRuntime,
  VfsError,
  type Runtime,
  type SharedFilesystemState,
} from "@waffle-os/runtime";
import { type SharedFilesystemOptions } from "@waffle-os/runtime/adapter/host";
import { FilesystemError, type FilesystemConnection } from "@waffle-os/runtime/adapter/host";
import { FilesystemService } from "@waffle-os/runtime/adapter/host";
import { withVfsImplementation } from "@waffle-os/runtime/testing/vfs-selector";
import { MemoryBackend } from "@waffle-os/runtime/adapter/host";
import { BrowserSession } from "bash-web/session";
import { acquireBrowserRuntime, type BrowserHostOptions } from "./runtime";
import { createStartupDiagnostics } from "../runtime/startup-diagnostics";
import { createStorageStartup, STORAGE_READY_TIMEOUT_MS, waitForStorage } from "../runtime/storage";

function opfs(options: Omit<SharedFilesystemOptions, "mode"> = {}) {
  return withVfsImplementation("opfs-memory", { mode: "fast", ...options });
}

function storageWorker(context: TestContext) {
  const previousWorker = globalThis.Worker;
  const isolation = Object.getOwnPropertyDescriptor(globalThis, "crossOriginIsolated");
  Object.defineProperty(globalThis, "crossOriginIsolated", { configurable: true, value: true });
  const workers: StorageWorker[] = [];
  class StorageWorker extends EventTarget {
    connection?: FilesystemConnection;
    service = new FilesystemService(new MemoryBackend());
    initialization?: { mode?: string; implementation?: string; whenBusy?: string };
    disposalRequested = false;
    holdDisposal = false;
    terminated = false;
    constructor() {
      super();
      workers.push(this);
    }
    postMessage(message: {
      connect?: FilesystemConnection;
      mode?: string;
      implementation?: string;
      whenBusy?: string;
      dispose?: boolean;
    }) {
      if (message.connect) {
        this.connection = message.connect;
        this.initialization = {
          mode: message.mode,
          implementation: message.implementation,
          whenBusy: message.whenBusy,
        };
      }
      if (message.dispose) {
        this.disposalRequested = true;
        if (!this.holdDisposal) queueMicrotask(() => this.finishDisposal());
      }
    }
    terminate() {
      this.terminated = true;
      this.service.dispose();
    }
    state(status: "waiting" | "ready") {
      if (status === "ready") this.service.connect(this.connection!);
      this.dispatchEvent(
        new MessageEvent("message", { data: { type: "filesystem-state", status } }),
      );
    }
    finishDisposal() {
      this.dispatchEvent(new MessageEvent("message", { data: { type: "filesystem-disposed" } }));
    }
  }
  globalThis.Worker = StorageWorker as unknown as typeof Worker;
  let runtime: Runtime | undefined;
  let disposalFailure: RegExp | undefined;
  context.after(async () => {
    // The final worker abort follows admitted consumer fences, not the dispose() call.
    for (const worker of workers) worker.holdDisposal = false;
    const disposing = runtime?.dispose();
    for (const worker of workers) {
      if (worker.disposalRequested) worker.finishDisposal();
    }
    try {
      if (disposing && disposalFailure) await assert.rejects(disposing, disposalFailure);
      else await disposing;
    } finally {
      for (const worker of workers) worker.connection?.port.close();
      globalThis.Worker = previousWorker;
      if (isolation) Object.defineProperty(globalThis, "crossOriginIsolated", isolation);
      else Reflect.deleteProperty(globalThis, "crossOriginIsolated");
    }
  });
  return {
    workerCount: () => workers.length,
    acquire(options: BrowserHostOptions = {}, search = "") {
      const lease = acquireBrowserRuntime(options, {
        workerURL: "https://example.test/fs-worker.js",
        search,
      });
      runtime = lease.runtime;
      return { runtime, lease, worker: workers.at(-1)! };
    },
    expectDisposalFailure(error: RegExp) {
      disposalFailure = error;
    },
    create(options: Parameters<typeof createRuntime>[0] = {}) {
      runtime = createRuntime({
        ...options,
        filesystem: { mode: "fast", ...options.filesystem },
        workers: { fs: "https://example.test/fs-worker.js", ...options.workers },
      });
      const worker = workers.at(-1)!;
      const implementation = runtime.filesystem.vfs.implementation;
      assert.equal(worker.initialization?.implementation, implementation);
      assert.equal(worker.initialization?.mode, "fast");
      return { runtime, worker };
    },
  };
}

/** A runtime under mocked timers whose startup stages feed one storage startup tracker. */
function observedStartup(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const startup = createStorageStartup();
  const { runtime, worker } = storageWorker(context).create({ onStartupStage: startup.observe });
  return { startup, runtime, worker };
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("waiting remains typed and pending until recovery reports ready, preserving the owner's observer", async (context) => {
  const fixture = storageWorker(context);
  const ownerStates: string[] = [];
  const owner = (state: SharedFilesystemState) => {
    ownerStates.push(state.status);
  };
  const { runtime, worker } = fixture.create({
    filesystem: opfs({ onStateChange: owner }),
  });
  assert.equal(runtime.filesystem.vfs.implementation, "opfs-memory");
  assert.deepEqual(worker.initialization, {
    mode: "fast",
    implementation: "opfs-memory",
    whenBusy: "wait",
  });
  const states: string[] = [];
  let ready = false;
  const opening = waitForStorage(runtime, new AbortController().signal, {
    onState: (state) => states.push(state.status),
  }).then(() => {
    ready = true;
  });
  worker.state("waiting");
  await turn();
  assert.equal(runtime.filesystem.state.status, "waiting");
  assert.equal(ready, false);
  assert.deepEqual(states, ["opening", "waiting"]);
  worker.state("ready");
  await opening;
  assert.deepEqual(states, ["opening", "waiting", "ready"]);
  assert.deepEqual(ownerStates, ["waiting", "ready"]);
  assert.equal(runtime.filesystem.onStateChange, owner);
});

test("shell startup timeout starts only after storage is ready", async (context) => {
  const fetch = globalThis.fetch;
  globalThis.fetch = () => new Promise<Response>(() => {});
  context.after(() => {
    globalThis.fetch = fetch;
  });
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create({ filesystem: opfs() });
  worker.state("waiting");
  let admitted = false;
  let rejected = false;
  const states: string[] = [];
  const starting = BrowserSession.create({
    runtime,
    cols: 80,
    rows: 24,
    startupTimeoutMs: 10,
    onOutput() {},
    onState() {},
    onStorageState(state) {
      states.push(state.status);
    },
  });
  const rejection = assert.rejects(starting, /Shell startup exceeded/).then(() => {
    rejected = true;
  });
  // A waiting session must not retain a shell consumer or issue filesystem requests yet.
  worker.connection!.port.addEventListener("message", () => {
    admitted = true;
  });
  worker.connection!.port.start();
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(rejected, false);
  assert.equal(admitted, false);
  assert.equal(states.at(-1), "waiting");
  worker.state("ready");
  await rejection;
  assert.equal(admitted, true, "shell initialization begins once storage is ready");
});

test("runtime disposal revokes synchronously and awaits the final waiting-storage acknowledgement", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create({ filesystem: opfs() });
  worker.holdDisposal = true;
  worker.state("waiting");
  const opening = waitForStorage(runtime, new AbortController().signal);
  const rejected = assert.rejects(opening, /storage was disposed/);
  let finished = false;
  const disposing = runtime.dispose().then(() => {
    finished = true;
  });
  assert.equal(runtime.disposed, true);
  assert.equal(worker.disposalRequested, false, "abort follows the runtime's consumer fences");
  await turn();
  assert.equal(worker.disposalRequested, true);
  await rejected;
  assert.equal(finished, false);
  assert.equal(worker.terminated, false);
  worker.finishDisposal();
  await disposing;
  assert.equal(worker.terminated, true);
  assert.equal(runtime.filesystem.state.status, "disposed");
});

for (const whenBusy of ["takeover", "wait"] as const) {
  test(`opening IndexedDB ${whenBusy} revokes queued work before joining an admitted consumer`, async (context) => {
    const fixture = storageWorker(context);
    const { runtime, worker } = fixture.create({ filesystem: { whenBusy } });
    let releaseStop!: () => void;
    const physicalStop = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let stopping = false;
    runtime.retainConsumer({
      filesystem: runtime.filesystem.createIdentity(),
      revoke() {},
      async stop() {
        stopping = true;
        await physicalStop;
      },
    });
    const cancelled = assert.rejects(
      runtime.filesystem.mkdirp("/pending"),
      (error: unknown) => error instanceof FilesystemError && error.errno === 11,
    );
    const disposing = runtime.dispose();
    try {
      await cancelled;
      await turn();
      assert.equal(stopping, true);
      assert.equal(worker.disposalRequested, false, "the consumer still owns its stop fence");
      assert.equal(worker.terminated, false);
    } finally {
      releaseStop();
      await disposing;
    }
    assert.equal(worker.disposalRequested, true);
    assert.equal(worker.terminated, true);
  });
}

test("cancelling a waiting session detaches its observer without disposing the borrowed runtime", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create({
    filesystem: { mode: "fast", whenBusy: "wait" },
  });
  worker.state("waiting");
  const controller = new AbortController();
  const starting = BrowserSession.create({
    runtime,
    signal: controller.signal,
    cols: 80,
    rows: 24,
    onOutput() {},
    onState() {},
  });
  controller.abort(new Error("Host closed"));
  await assert.rejects(starting, /cancelled/);
  assert.equal(runtime.disposed, false);
  assert.equal(runtime.filesystem.onStateChange, undefined);
  assert.equal(worker.disposalRequested, false);
});

test("concurrent storage waiters detach without replacing the owner's observer", async (context) => {
  const fixture = storageWorker(context);
  const owner = () => {};
  const { runtime, worker } = fixture.create({
    filesystem: opfs({ onStateChange: owner }),
  });
  const cancelled = new AbortController();
  const first = waitForStorage(runtime, cancelled.signal);
  const second = waitForStorage(runtime, new AbortController().signal);
  cancelled.abort(new Error("First consumer left"));
  await assert.rejects(first, /First consumer left/);
  assert.notEqual(runtime.filesystem.onStateChange, owner);
  worker.state("ready");
  await second;
  assert.equal(runtime.filesystem.onStateChange, owner);
});

test("initial storage opening has a separate generous readiness bound", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create({ filesystem: opfs() });
  let failed = false;
  const opening = waitForStorage(runtime, new AbortController().signal);
  const rejected = assert
    .rejects(opening, /Browser storage did not become ready within 60 seconds/)
    .then(() => {
      failed = true;
    });
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(failed, false);
  context.mock.timers.tick(1);
  await rejected;
  assert.equal(runtime.filesystem.onStateChange, undefined);
  assert.equal(runtime.disposed, false, "the runtime still belongs to its application");
  assert.equal(worker.disposalRequested, false);
});

test("ownership waiting disarms the opening guard without starting the shell guard", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create({ filesystem: opfs() });
  let ready = false;
  const opening = waitForStorage(runtime, new AbortController().signal).then(() => {
    ready = true;
  });
  context.mock.timers.tick(1000);
  worker.state("waiting");
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 3);
  await Promise.resolve();
  assert.equal(ready, false);
  assert.equal(runtime.filesystem.state.status, "waiting");
  worker.state("ready");
  await opening;
});

for (const outcome of ["ready", "cancelled"] as const)
  test(`storage ${outcome} removes its opening timer and observer`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const fixture = storageWorker(context);
    const { runtime, worker } = fixture.create({ filesystem: opfs() });
    const clear = context.mock.method(globalThis, "clearTimeout");
    const controller = new AbortController();
    const opening = waitForStorage(runtime, controller.signal);
    if (outcome === "ready") {
      worker.state("ready");
      await opening;
    } else {
      controller.abort(new Error("Host left during opening"));
      await assert.rejects(opening, /Host left during opening/);
    }
    assert.equal(
      clear.mock.callCount(),
      1,
      "the scheduled timer must be cleared, not merely ignored later",
    );
    assert.notEqual(clear.mock.calls[0].arguments[0], undefined);
    assert.equal(runtime.filesystem.onStateChange, undefined);
    context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 2);
  });

test("storage defaults are forwarded unchanged and OPFS takeover is rejected", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create();
  assert.deepEqual(worker.initialization, {
    mode: "fast",
    implementation: "indexeddb",
    whenBusy: "takeover",
  });
  // Default IndexedDB startup is cancellable even before storage becomes ready.
  await runtime.dispose();
  const invalid = withVfsImplementation("opfs-memory", { mode: "fast", whenBusy: "takeover" });
  assert.throws(
    () => createRuntime({ filesystem: invalid }),
    /opfs-memory does not support whenBusy: takeover/,
  );
});

test("a queued ownership wait gets a fresh recovery budget only after the lock grant", async (context) => {
  const { startup, runtime, worker } = observedStartup(context);
  const diagnostics = createStartupDiagnostics(1);
  const opening = waitForStorage(runtime, new AbortController().signal, {
    startup,
    onStartupStage: diagnostics.observe,
  });
  let failed = false;
  const rejected = assert
    .rejects(opening, /storage recovery did not finish within 60 seconds/)
    .then(() => {
      failed = true;
    });
  worker.state("waiting");
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 3);
  await Promise.resolve();
  assert.equal(failed, false, "another tab can own the workspace indefinitely");
  worker.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "filesystem-startup", stage: "filesystem-lock-acquired", timestamp: 123 },
    }),
  );
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(failed, false);
  // Neither another waiting observation nor a duplicate milestone may erase/reset recovery.
  worker.state("waiting");
  startup.observe("filesystem-lock-acquired", 456);
  context.mock.timers.tick(1);
  await rejected;
  assert.equal(runtime.disposed, false, "the application still owns teardown");
  assert.equal(runtime.filesystem.onStateChange, undefined);
  assert.deepEqual(diagnostics.snapshot().pending, ["storage-wait-requested"]);
});

test("lock acquisition without ownership waiting preserves the total opening budget", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = storageWorker(context);
  const startup = createStorageStartup();
  const { runtime } = fixture.create();
  const opening = waitForStorage(runtime, new AbortController().signal, { startup });
  let failure: unknown;
  const completed = opening.catch((error: unknown) => {
    failure = error;
  });
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS - 1000);
  startup.observe("filesystem-lock-acquired", 1);
  context.mock.timers.tick(999);
  await Promise.resolve();
  assert.equal(failure, undefined);
  context.mock.timers.tick(1);
  await Promise.resolve();
  assert.match(String(failure), /Browser storage did not become ready within 60 seconds/);
  await completed;
  assert.equal(runtime.filesystem.onStateChange, undefined);
});

test("a replayed lock grant without ownership waiting keeps the opening guard", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = storageWorker(context);
  const startup = createStorageStartup();
  const { runtime } = fixture.create();
  startup.observe("filesystem-lock-acquired", 1);
  const opening = waitForStorage(runtime, new AbortController().signal, { startup });
  const rejected = assert.rejects(
    opening,
    /Browser storage did not become ready within 60 seconds/,
  );
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS);
  await rejected;
  assert.equal(runtime.filesystem.onStateChange, undefined);
});

test("a lock grant preceding subscription retains its elapsed recovery time", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  context.mock.method(performance, "now", () => now);
  const fixture = storageWorker(context);
  const startup = createStorageStartup();
  const { runtime, worker } = fixture.create();
  startup.observe("filesystem-lock-acquired", 99);
  now += STORAGE_READY_TIMEOUT_MS - 1000;
  worker.state("waiting");
  const opening = waitForStorage(runtime, new AbortController().signal, { startup });
  const rejected = assert.rejects(opening, /storage recovery/);
  context.mock.timers.tick(1000);
  await rejected;
});

for (const outcome of ["ready", "cancelled", "disposed", "failed"] as const) {
  test(`recovery ${outcome} detaches its milestone listener and clears the guard`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const fixture = storageWorker(context);
    const startup = createStorageStartup();
    const { runtime, worker } = fixture.create();
    const subscribe = startup.onLockAcquired;
    let detached = 0;
    context.mock.method(startup, "onLockAcquired", (listener: Parameters<typeof subscribe>[0]) => {
      const detach = subscribe(listener);
      return () => {
        detached++;
        detach();
      };
    });
    const controller = new AbortController();
    const opening = waitForStorage(runtime, controller.signal, { startup });
    const completed = outcome === "ready" ? opening : assert.rejects(opening);
    worker.state("waiting");
    startup.observe("filesystem-lock-acquired", 1);
    const clear = context.mock.method(globalThis, "clearTimeout");
    if (outcome === "ready") worker.state("ready");
    if (outcome === "cancelled") controller.abort(new Error("Host stopped"));
    if (outcome === "disposed") await runtime.dispose();
    if (outcome === "failed") fixture.expectDisposalFailure(/Recovery failed/);
    if (outcome === "failed")
      worker.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "filesystem-error", message: "Recovery failed" },
        }),
      );
    await completed;
    assert.equal(detached, 1);
    assert.equal(clear.mock.callCount(), 1);
    assert.notEqual(clear.mock.calls[0].arguments[0], undefined);
    context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 2);
  });
}

test("the storage await resolves independently of registration and preserves runtime timestamps", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create();
  const startup = createStorageStartup();
  const diagnostics = createStartupDiagnostics(4);
  diagnostics.observe("runtime-lease-requested", 10);
  diagnostics.observe("filesystem-lock-acquired", 20);
  startup.observe("filesystem-lock-acquired", 20);
  const opening = waitForStorage(runtime, new AbortController().signal, {
    startup,
    onStartupStage: diagnostics.observe,
  });
  worker.state("ready");
  await opening;
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.stages["filesystem-lock-acquired"], 20);
  assert.ok(
    snapshot.stages["storage-wait-resolved"]! >= snapshot.stages["storage-wait-requested"]!,
  );
  assert.deepEqual(snapshot.pending, ["runtime-lease-requested"]);
});

for (const notification of ["initial", "later"] as const) {
  test(`storage rejects undefined thrown by the ${notification} state observer`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const fixture = storageWorker(context);
    const { runtime, worker } = fixture.create();
    const diagnostics = createStartupDiagnostics(1);
    const opening = waitForStorage(runtime, new AbortController().signal, {
      onStartupStage: diagnostics.observe,
      onState(state) {
        if (notification === "initial" || state.status === "waiting") throw undefined;
      },
    });
    const rejected = assert.rejects(opening, (reason: unknown) => {
      assert.equal(reason, undefined);
      return true;
    });
    if (notification === "later") worker.state("waiting");
    await rejected;
    assert.equal(
      runtime.filesystem.state.status,
      notification === "initial" ? "opening" : "waiting",
    );
    assert.equal(diagnostics.snapshot().stages["storage-wait-resolved"], undefined);
    assert.deepEqual(diagnostics.snapshot().pending, ["storage-wait-requested"]);
    assert.equal(runtime.filesystem.onStateChange, undefined);
    assert.equal(runtime.disposed, false);
    assert.equal(worker.disposalRequested, false);
    context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 2);
  });
}

test("storage markers ignore thrown, rejected and never-settling diagnostic observers", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, worker } = fixture.create();
  const thrown = waitForStorage(runtime, new AbortController().signal, {
    onStartupStage() {
      throw new Error("Observer failed");
    },
  });
  const rejected = waitForStorage(runtime, new AbortController().signal, {
    onStartupStage: () => Promise.reject(new Error("Observer rejected")),
  });
  const pending = waitForStorage(runtime, new AbortController().signal, {
    onStartupStage: () => new Promise<void>(() => {}),
  });
  worker.state("ready");
  await Promise.all([thrown, rejected, pending]);
  assert.equal(runtime.filesystem.onStateChange, undefined);
});

test("a borrowed session bounds acquired recovery without disposing its runtime", async (context) => {
  const { startup, runtime, worker } = observedStartup(context);
  worker.state("waiting");
  const starting = BrowserSession.create({
    runtime,
    storageStartup: startup,
    cols: 80,
    rows: 24,
    onOutput() {},
    onState() {},
  });
  const rejected = assert.rejects(starting, /storage recovery/);
  startup.observe("filesystem-lock-acquired", 1);
  context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS);
  await rejected;
  assert.equal(runtime.disposed, false);
  assert.equal(runtime.filesystem.onStateChange, undefined);
  assert.equal(worker.disposalRequested, false);
});

test("SAFE selection preserves its typed error before allocating a worker", (context) => {
  storageWorker(context);
  assert.throws(
    () => createRuntime({ filesystem: { mode: "safe" as never } }),
    (error: unknown) =>
      error instanceof VfsError && error.code === "UNSUPPORTED_VFS" && error.vfs === "safe",
  );
});

test("foreign workspace startup preserves INVALID_VFS_FORMAT through readiness", async (context) => {
  const fixture = storageWorker(context);
  fixture.expectDisposalFailure(/Foreign workspace must not be replaced/);
  const { runtime, worker } = fixture.create();
  const opening = waitForStorage(runtime, new AbortController().signal);
  const rejected = assert.rejects(
    opening,
    (error: unknown) =>
      error instanceof VfsError && error.code === "INVALID_VFS_FORMAT" && error.vfs === "indexeddb",
  );
  worker.dispatchEvent(
    new MessageEvent("message", {
      data: {
        type: "filesystem-error",
        name: "VfsError",
        code: "INVALID_VFS_FORMAT",
        vfs: "indexeddb",
        message: "Foreign workspace must not be replaced",
      },
    }),
  );
  await rejected;
  assert.equal(runtime.filesystem.state.status, "failed");
});

for (const mode of ["fast", "memory"] as const) {
  test(`standalone owns the selected ${mode} runtime and awaits its close`, async (context) => {
    const fixture = storageWorker(context);
    const { runtime, lease, worker } = fixture.acquire({ mode });
    assert.equal(runtime.filesystem.vfs.mode, mode);
    assert.equal(worker.initialization?.mode, mode);
    worker.state("ready");
    await waitForStorage(runtime, new AbortController().signal);
    worker.holdDisposal = true;
    const disposing = lease.dispose();
    const repeated = lease.dispose();
    assert.equal(repeated, disposing);
    assert.equal(runtime.disposed, true);
    await turn();
    if (mode === "fast") {
      assert.equal(worker.disposalRequested, true);
      assert.equal(worker.terminated, false);
      worker.finishDisposal();
    }
    await disposing;
    assert.equal(worker.disposalRequested, mode === "fast");
    assert.equal(worker.terminated, true);
  });

  test(`standalone query selects ${mode} only when no explicit mode is provided`, async (context) => {
    const fixture = storageWorker(context);
    const { runtime, lease } = fixture.acquire({}, `?mode=${mode}`);
    assert.equal(runtime.filesystem.vfs.mode, mode);
    await lease.dispose();
  });
}

test("standalone explicit memory overrides the query without opening persistent storage", async (context) => {
  const fixture = storageWorker(context);
  const { runtime, lease, worker } = fixture.acquire({ mode: "memory" }, "?mode=safe");
  assert.equal(runtime.filesystem.vfs.implementation, "memory");
  assert.equal(worker.initialization?.implementation, "memory");
  await lease.dispose();
});

for (const mode of ["safe", "unknown", "FAST", ""]) {
  test(`standalone rejects query mode ${JSON.stringify(mode)} before creating an owner`, (context) => {
    const fixture = storageWorker(context);
    assert.throws(
      () => fixture.acquire({}, `?mode=${mode}`),
      (error: unknown) => error instanceof VfsError && error.code === "UNSUPPORTED_VFS",
    );
    assert.equal(fixture.workerCount(), 0);
  });
}

test("standalone rejects an untyped mode option before creating an owner", (context) => {
  const fixture = storageWorker(context);
  assert.throws(
    () => Reflect.apply(fixture.acquire, undefined, [{ mode: "safe" }]),
    (error: unknown) => error instanceof VfsError && error.code === "UNSUPPORTED_VFS",
  );
  assert.equal(fixture.workerCount(), 0);
});
