import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  createRuntime,
  VfsError,
  type Runtime,
  type SharedFilesystemState,
} from "@waffle-os/runtime";
import { installVfsKernelWorker } from "@waffle-os/runtime/adapter/host";
import { BrowserSession } from "bash-web/session";
import { acquireBrowserRuntime, DEFAULT_WORKSPACE, type BrowserHostOptions } from "./runtime";
import { createStartupDiagnostics, type StartupStage } from "../runtime/startup-diagnostics";
import { STORAGE_READY_TIMEOUT_MS, waitForStorage } from "../runtime/storage";

type KernelRequest = { readonly id: number; readonly type?: string; readonly config?: unknown };
type KernelFailure = { readonly code: string; readonly message: string };

/**
 * Waffle's real VFS kernel on an in-process MessageChannel. Kernel replies are held until
 * `release()`, so a test decides when storage leaves `opening`.
 */
class KernelWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  private readonly channel = new MessageChannel();
  private held: unknown[] | undefined = [];
  /** The `init` config the runtime sent, which names the workspace it mounts. */
  initConfig: unknown;

  constructor(
    readonly workers: KernelWorker[],
    private readonly failInit: KernelFailure | undefined,
  ) {
    workers.push(this);
    installVfsKernelWorker(this.channel.port2);
    this.channel.port1.onmessage = (event) => this.deliver(event.data);
  }

  postMessage(message: KernelRequest, transfer?: Transferable[]) {
    if (message.type === "init") this.initConfig = message.config;
    if (message.type === "init" && this.failInit) {
      this.deliver({ id: message.id, ok: false, ...this.failInit });
      return;
    }
    this.channel.port1.postMessage(message, transfer ?? []);
  }

  terminate() {
    this.terminated = true;
    this.channel.port1.close();
    this.channel.port2.close();
  }

  release() {
    const held = this.held ?? [];
    this.held = undefined;
    for (const data of held) this.deliver(data);
  }

  private deliver(data: unknown) {
    if (this.held) {
      this.held.push(data);
      return;
    }
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

/** `failStartup` answers each kernel's startup with that error instead of opening storage. */
function kernel(context: TestContext, failStartup?: KernelFailure) {
  const previousWorker = globalThis.Worker;
  const isolation = Object.getOwnPropertyDescriptor(globalThis, "crossOriginIsolated");
  Object.defineProperty(globalThis, "crossOriginIsolated", { configurable: true, value: true });
  const workers: KernelWorker[] = [];
  globalThis.Worker = class extends KernelWorker {
    constructor() {
      super(workers, failStartup);
    }
  } as unknown as typeof Worker;
  const runtimes: Runtime[] = [];
  context.after(async () => {
    for (const worker of workers) worker.release();
    try {
      await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()));
    } finally {
      globalThis.Worker = previousWorker;
      if (isolation) Object.defineProperty(globalThis, "crossOriginIsolated", isolation);
      else Reflect.deleteProperty(globalThis, "crossOriginIsolated");
    }
  });
  return {
    workerCount: () => workers.length,
    create(options: Parameters<typeof createRuntime>[0] = {}) {
      const runtime = createRuntime({
        ...options,
        filesystem: { storage: "memory", ...options.filesystem },
        workers: { fs: "https://example.test/fs-worker.js", ...options.workers },
      });
      runtimes.push(runtime);
      return { runtime, worker: workers.at(-1)! };
    },
    acquire(
      options: BrowserHostOptions = {},
      search = "",
      onStartupStage?: (stage: StartupStage) => void,
    ) {
      const lease = acquireBrowserRuntime(options, {
        workerURL: "https://example.test/fs-worker.js",
        search,
        onStartupStage,
      });
      runtimes.push(lease.runtime);
      return { runtime: lease.runtime, lease, worker: workers.at(-1)! };
    },
  };
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the storage wait resolves on ready and restores the owner's observer", async (context) => {
  const ownerStates: string[] = [];
  const owner = (state: SharedFilesystemState) => {
    ownerStates.push(state.status);
  };
  const { runtime, worker } = kernel(context).create({ filesystem: { onStateChange: owner } });
  const states: string[] = [];
  const opening = waitForStorage(runtime, new AbortController().signal, {
    onState: (state) => states.push(state.status),
  });
  await turn();
  assert.deepEqual(states, ["opening"]);
  worker.release();
  await opening;
  assert.deepEqual(states, ["opening", "ready"]);
  assert.deepEqual(ownerStates, ["ready"]);
  assert.equal(runtime.filesystem.onStateChange, owner);
});

test("shell startup timeout starts only after storage is ready", async (context) => {
  const fetch = globalThis.fetch;
  globalThis.fetch = () => new Promise<Response>(() => {});
  context.after(() => {
    globalThis.fetch = fetch;
  });
  const { runtime, worker } = kernel(context).create();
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
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(rejected, false);
  assert.deepEqual(states, ["opening"]);
  worker.release();
  await rejection;
  assert.equal(states.at(-1), "ready");
});

test("runtime disposal during opening settles the storage wait and stops the kernel", async (context) => {
  const { runtime, worker } = kernel(context).create();
  const opening = waitForStorage(runtime, new AbortController().signal);
  const disposing = runtime.dispose();
  assert.equal(runtime.disposed, true);
  // Waffle finishes a memory runtime's startup before disposing it, so the wait may see ready.
  worker.release();
  await Promise.allSettled([opening]);
  await disposing;
  assert.equal(worker.terminated, true);
  assert.equal(runtime.filesystem.state.status, "disposed");
  await assert.rejects(
    waitForStorage(runtime, new AbortController().signal),
    /Runtime is disposed/,
  );
});

test("cancelling an opening session detaches its observer without disposing the borrowed runtime", async (context) => {
  const { runtime, worker } = kernel(context).create();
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
  assert.equal(worker.terminated, false);
});

test("concurrent storage waiters detach without replacing the owner's observer", async (context) => {
  const owner = () => {};
  const { runtime, worker } = kernel(context).create({ filesystem: { onStateChange: owner } });
  const cancelled = new AbortController();
  const first = waitForStorage(runtime, cancelled.signal);
  const second = waitForStorage(runtime, new AbortController().signal);
  cancelled.abort(new Error("First consumer left"));
  await assert.rejects(first, /First consumer left/);
  assert.notEqual(runtime.filesystem.onStateChange, owner);
  worker.release();
  await second;
  assert.equal(runtime.filesystem.onStateChange, owner);
});

test("storage opening has its own generous readiness bound", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, worker } = kernel(context).create();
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
  assert.equal(worker.terminated, false);
});

for (const outcome of ["ready", "cancelled"] as const)
  test(`storage ${outcome} removes its opening timer and observer`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { runtime, worker } = kernel(context).create();
    const clear = context.mock.method(globalThis, "clearTimeout");
    const controller = new AbortController();
    const opening = waitForStorage(runtime, controller.signal);
    if (outcome === "ready") {
      worker.release();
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

test("the storage await records its own markers beside Waffle's startup stages", async (context) => {
  const diagnostics = createStartupDiagnostics(4);
  diagnostics.observe("runtime-lease-requested", 10);
  const { runtime, worker } = kernel(context).acquire({ storage: "memory" }, "", (stage) =>
    diagnostics.observe(stage, performance.timeOrigin + performance.now()),
  );
  const opening = waitForStorage(runtime, new AbortController().signal, {
    onStartupStage: diagnostics.observe,
  });
  worker.release();
  await opening;
  const snapshot = diagnostics.snapshot();
  assert.ok(snapshot.stages["filesystem-opening"]! <= snapshot.stages["filesystem-ready"]!);
  assert.ok(
    snapshot.stages["storage-wait-resolved"]! >= snapshot.stages["storage-wait-requested"]!,
  );
  assert.deepEqual(snapshot.pending, ["runtime-lease-requested"]);
});

for (const notification of ["initial", "later"] as const) {
  test(`storage rejects undefined thrown by the ${notification} state observer`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { runtime, worker } = kernel(context).create();
    const diagnostics = createStartupDiagnostics(1);
    const opening = waitForStorage(runtime, new AbortController().signal, {
      onStartupStage: diagnostics.observe,
      onState(state) {
        if (notification === "initial" || state.status === "ready") throw undefined;
      },
    });
    const rejected = assert.rejects(opening, (reason: unknown) => {
      assert.equal(reason, undefined);
      return true;
    });
    if (notification === "later") worker.release();
    await rejected;
    assert.equal(diagnostics.snapshot().stages["storage-wait-resolved"], undefined);
    assert.deepEqual(diagnostics.snapshot().pending, ["storage-wait-requested"]);
    assert.equal(runtime.filesystem.onStateChange, undefined);
    assert.equal(runtime.disposed, false);
    context.mock.timers.tick(STORAGE_READY_TIMEOUT_MS * 2);
  });
}

test("storage markers ignore thrown, rejected and never-settling diagnostic observers", async (context) => {
  const { runtime, worker } = kernel(context).create();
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
  worker.release();
  await Promise.all([thrown, rejected, pending]);
  assert.equal(runtime.filesystem.onStateChange, undefined);
});

test("an old-format workspace fails startup with UNSUPPORTED_FORMAT", async (context) => {
  const { runtime, worker } = kernel(context, {
    code: "UNSUPPORTED_FORMAT",
    message: "uses the legacy Waffle fs format",
  }).create();
  worker.release();
  const rejection: unknown = await waitForStorage(runtime, new AbortController().signal).then(
    () => assert.fail("an old-format workspace must not open"),
    (error: unknown) => error,
  );
  assert.ok(rejection instanceof VfsError);
  assert.equal(rejection.code, "UNSUPPORTED_FORMAT");
  assert.equal(runtime.filesystem.state.status, "failed");
});

for (const storage of ["indexeddb", "memory"] as const) {
  test(`standalone owns the selected ${storage} runtime and awaits its close`, async (context) => {
    const { runtime, lease, worker } = kernel(context).acquire({ storage });
    assert.equal(runtime.filesystem.vfs.storage, storage);
    worker.release();
    const disposing = lease.dispose();
    assert.equal(runtime.disposed, true);
    await disposing;
    await lease.dispose();
    assert.equal(worker.terminated, true);
  });

  test(`standalone query selects ${storage} only when no explicit storage is provided`, async (context) => {
    const { runtime, lease, worker } = kernel(context).acquire({}, `?storage=${storage}`);
    assert.equal(runtime.filesystem.vfs.storage, storage);
    worker.release();
    await lease.dispose();
  });
}

test("standalone defaults to bash-web's own saved IndexedDB workspace", (context) => {
  const { runtime, worker } = kernel(context).acquire();
  assert.equal(runtime.filesystem.vfs.storage, "indexeddb");
  assert.equal(DEFAULT_WORKSPACE, "bash-web");
  assert.deepEqual(diskWorkspaces(worker), [{ backend: "indexeddb", workspace: "bash-web" }]);
  worker.release();
});

/** The diskfs workspaces a kernel Worker was told to mount. */
function diskWorkspaces(worker: KernelWorker) {
  const config = worker.initConfig;
  assert.ok(config && typeof config === "object" && "mounts" in config);
  assert.ok(Array.isArray(config.mounts));
  return config.mounts
    .filter((mount: { type?: string }) => mount.type === "diskfs")
    .map((mount: { backend?: string; workspace?: string }) => ({
      backend: mount.backend,
      workspace: mount.workspace,
    }));
}

test("standalone explicit memory overrides the query without opening persistent storage", (context) => {
  const { runtime, worker } = kernel(context).acquire({ storage: "memory" }, "?storage=safe");
  assert.equal(runtime.filesystem.vfs.storage, "memory");
  assert.deepEqual(diskWorkspaces(worker), []);
  worker.release();
});

for (const storage of ["safe", "fast", "opfs", "IndexedDB", ""]) {
  test(`standalone rejects query storage ${JSON.stringify(storage)} before creating an owner`, (context) => {
    const fixture = kernel(context);
    assert.throws(
      () => fixture.acquire({}, `?storage=${storage}`),
      (error: unknown) => error instanceof VfsError && error.code === "INVALID_VFS_SETTINGS",
    );
    assert.equal(fixture.workerCount(), 0);
  });
}

test("standalone rejects an untyped storage option before creating an owner", (context) => {
  const fixture = kernel(context);
  assert.throws(
    () => Reflect.apply(fixture.acquire, undefined, [{ storage: "opfs" }]),
    (error: unknown) => error instanceof VfsError && error.code === "INVALID_VFS_SETTINGS",
  );
  assert.equal(fixture.workerCount(), 0);
});
