// Original telemetry lifecycle regressions. Diagnostics borrow pipe state without owning it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ProcessService, Runtime } from "@waffle-os/runtime";
import { DescriptorTable } from "@waffle-os/runtime/adapter/worker";
import { claimOutcome } from "@waffle-os/runtime/adapter/host";
import { PipeController } from "@waffle-os/runtime/adapter/host";
import { ProcessErrno, ProcessError } from "@waffle-os/runtime/adapter/host";
import {
  confirmWorkerProcessJob,
  createWorkerProcessTransport,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "@waffle-os/runtime/adapter/host";
import { WorkerProcessClient } from "@waffle-os/runtime/adapter/worker";
import {
  observeGuest,
  observeProcessMessage,
  observeProcessService,
  observeRoot,
  runtimeSnapshot,
} from "./diagnostics";

function completedChild(context: TestContext) {
  const runtime = {} as Runtime;
  const transport = createWorkerProcessTransport({ capacity: 8 });
  const descriptors = new DescriptorTable();
  const unused = (): never => {
    throw new Error("No descriptor transfers in snapshot probe");
  };
  const children: WorkerProcessTransport[] = [];
  const client = new WorkerProcessClient({
    transport,
    descriptors,
    codec: { export: unused, import: unused, discard: unused },
    postMessage(message) {
      if (message.operation !== "spawn") return;
      children.push(message.transport);
      claimOutcome(workerProcessState(message.transport).signals.outcome, {
        kind: "exited",
        code: 0,
      });
      confirmWorkerProcessJob(message.transport);
    },
  });
  const child = client.spawn(client.pid, {
    executable: "/bin/probe",
    argv: [],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  });
  const observedTransport = {
    ...transport,
    get directory() {
      return transport.directory;
    },
  };
  const observation = observeRoot(runtime, observedTransport, new SharedArrayBuffer(8));
  const retireGuest = observeGuest(runtime, child);
  context.after(() => {
    observation.retired();
    retireGuest();
    descriptors.dispose();
  });
  return {
    runtime,
    transport,
    observedTransport,
    client,
    child,
    childTransport: children[0]!,
    retireGuest,
  };
}

test("retiring an old image cannot erase successor memory observation at the same PID", (context) => {
  const { runtime, child, retireGuest } = completedChild(context);
  const memory = new SharedArrayBuffer(8);
  Atomics.store(new BigInt64Array(memory), 0, 65536n);
  const retireSuccessor = observeGuest(runtime, child, memory);
  context.after(retireSuccessor);
  retireGuest();
  assert.equal(runtimeSnapshot(runtime).roots[0]!.guests[0]!.memoryBytes, 65536);
  retireSuccessor();
  assert.equal(runtimeSnapshot(runtime).roots[0]!.workers, 0);
});

test("snapshot ignores a process collected between enumeration and reading its state", (context) => {
  const { runtime, transport, observedTransport, client, child } = completedChild(context);
  assert.equal(runtimeSnapshot(runtime).roots[0]!.retainedSlots, 2);
  let reads = 0;
  context.mock.getter(observedTransport, "directory", () => {
    // First read lists both slots. Collect on the next read, before state lookup.
    if (++reads === 2) assert.equal(client.wait(client.pid, child)!.code, 0);
    return transport.directory;
  });
  const root = runtimeSnapshot(runtime).roots[0]!;
  assert.ok(reads >= 2);
  assert.equal(root.pid, client.pid);
  assert.equal(root.retainedSlots, 1);
  assert.equal(root.workers, 0);
  assert.deepEqual(root.guests, []);
});

test("snapshot ignores a collected job during state decoding", (context) => {
  const { runtime, transport, observedTransport } = completedChild(context);
  let reads = 0;
  context.mock.getter(observedTransport, "directory", () => {
    if (++reads === 5) throw new ProcessError(ProcessErrno.CHILD, "job has been collected");
    return transport.directory;
  });
  const root = runtimeSnapshot(runtime).roots[0]!;
  assert.equal(root.retainedSlots, 1);
  assert.equal(root.workers, 0);
});

test("worker memory merges by root and directory without losing unknown or retained rows", (context) => {
  const { runtime, transport, client, child, retireGuest } = completedChild(context);
  const directory = workerProcessDirectoryId(transport);
  const retained = child + 100;
  const zero = child + 101;
  const identity = { parentPid: client.pid, rootPid: client.pid, job: 0, directory };
  let rows = [
    { pid: child, ...identity, bytes: null },
    { pid: retained, ...identity, bytes: 4096 },
    { pid: zero, ...identity, bytes: 0 },
    { pid: child + 102, ...identity, rootPid: client.pid + 1, bytes: 8192 },
    { pid: child + 103, ...identity, directory: "another-root", bytes: 8192 },
  ];
  observeProcessService(runtime, { workerMemory: () => rows } as unknown as ProcessService);
  const root = runtimeSnapshot(runtime).roots[0]!;
  assert.equal(root.workers, 3);
  assert.deepEqual(root.guests, [
    { pid: child, memoryBytes: null, source: "adapter+waffle" },
    { pid: retained, memoryBytes: 4096, source: "waffle" },
    { pid: zero, memoryBytes: 0, source: "waffle" },
  ]);
  retireGuest();
  assert.deepEqual(runtimeSnapshot(runtime).roots[0]!.guests[0], {
    pid: child,
    memoryBytes: null,
    source: "waffle",
  });
  // Waffle removes its rows only after physical cleanup; adapter retirement does not do it.
  rows = [];
  assert.deepEqual(runtimeSnapshot(runtime).roots[0]!.guests, []);
});

test("a delayed pipe observation ignores its collected sender", (context) => {
  const { runtime, client, child, childTransport } = completedChild(context);
  const pipe = new PipeController({ capacity: 8, maxReaders: 1, maxWriters: 1, relay: "manual" });
  context.after(() => pipe.dispose());
  const handle = pipe.retain(child, "read").handle();
  assert.equal(client.wait(client.pid, child)!.code, 0);
  observeProcessMessage(runtime, {
    type: "runtime-proc",
    operation: "pipe",
    transport: childTransport,
    handle,
  });
  assert.equal(runtimeSnapshot(runtime).roots[0]!.pipes, 0);
});

test("snapshot does not hide invalid process directories", (context) => {
  const runtime = {} as Runtime;
  const transport = createWorkerProcessTransport({ capacity: 8 });
  const observation = observeRoot(runtime, transport, new SharedArrayBuffer(8));
  context.after(() => observation.retired());
  const directory = transport.directory;
  let reads = 0;
  Object.defineProperty(transport, "directory", {
    get: () => (++reads === 1 ? directory : new SharedArrayBuffer(7)),
  });
  assert.throws(() => runtimeSnapshot(runtime), TypeError);
  assert.equal(reads, 2, "invalid state lookup must escape the per-entry collection guard");
});

for (const retire of [false, true]) {
  test(`pipe observations release buffers without snapshot polling (${retire ? "root retired" : "pipe closed"})`, (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const runtime = {} as Runtime;
    const transport = createWorkerProcessTransport({ capacity: 8 });
    const observation = observeRoot(runtime, transport, new SharedArrayBuffer(8));
    const pipe = new PipeController({ capacity: 8, maxReaders: 1, maxWriters: 1, relay: "manual" });
    context.after(() => {
      observation.retired();
      pipe.dispose();
    });
    const pid = workerProcessState(transport).pid;
    const reader = pipe.retain(pid, "read");
    const writer = pipe.retain(pid, "write");
    const getter = Object.getOwnPropertyDescriptor(PipeController.prototype, "closed")!.get!;
    const closed = context.mock.getter(PipeController.prototype, "closed", getter);
    observeProcessMessage(runtime, {
      type: "runtime-proc",
      operation: "pipe",
      transport,
      handle: reader.handle(),
    });
    if (retire) observation.retired();
    else {
      reader.close();
      writer.close();
    }
    // No runtimeSnapshot call occurs until after the closure sweep. Its getter
    // proves closure was observed autonomously, not as a side effect of inspection.
    context.mock.timers.tick(100);
    assert.equal(closed.mock.callCount(), retire ? 0 : 1);
    context.mock.timers.tick(10000);
    assert.equal(
      closed.mock.callCount(),
      retire ? 0 : 1,
      "no timer or controller remains retained",
    );
    const snapshot = runtimeSnapshot(runtime);
    if (retire) assert.equal(snapshot.roots.length, 0);
    else assert.equal(snapshot.roots[0]!.pipes, 0);
  });
}
