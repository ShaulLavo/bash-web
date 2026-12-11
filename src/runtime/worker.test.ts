// Original worker telemetry regressions; no guest execution or filesystem service is needed.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DescriptorTable } from "@waffle-os/runtime/adapter/worker";
import { SharedBridge, control } from "../bridge";
import { shellExecutor, type ShellWorkerRequest } from "./worker";
import { createWorkerProcessTransport } from "@waffle-os/runtime/adapter/host";
import { createTerminalProducer } from "./terminal-producer";

function fixture(terminal?: SharedArrayBuffer, owner?: TestContext) {
  const runtimeProcess = createWorkerProcessTransport();
  const producer = terminal
    ? createTerminalProducer({
        controller: runtimeProcess,
        geometry: { columns: 80, rows: 24 },
        checkActive() {},
      })
    : undefined;
  if (producer) {
    runtimeProcess.data = producer.rootMetadata;
    owner?.after(() => producer.dispose());
  }
  const request = {
    terminal,
    runtimeProcess,
    memoryUsage: new SharedArrayBuffer(8),
  } as ShellWorkerRequest;
  const executor = shellExecutor(request);
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 3 });
  const context = {
    instance: { exports: { memory } },
    wasi: { descriptors: new DescriptorTable() },
  } as unknown as Parameters<NonNullable<typeof executor.instantiated>>[0];
  return { request, executor, memory, context };
}

test("root memory growth updates both terminal metrics and process diagnostics at reactor polls", async (owner) => {
  const terminal = new SharedBridge();
  const { request, executor, memory, context } = fixture(terminal.buffer, owner);
  const clock = () => 17;
  const imports = {
    wasi_snapshot_preview1: { clock_time_get: clock },
    runtime_proc: {
      poll: (pointer: number, count: number, timeout: number, output: number) => ({
        pointer,
        count,
        timeout,
        output,
      }),
    },
  };
  executor.imports!(imports, context);
  assert.equal(imports.wasi_snapshot_preview1.clock_time_get, clock);
  await executor.instantiated!(context);
  assert.equal(Atomics.load(terminal.state, control.memory), 65536);
  assert.equal(Atomics.load(new BigInt64Array(request.memoryUsage!), 0), 65536n);
  memory.grow(1);
  assert.deepEqual(imports.runtime_proc.poll(1, 2, 3, 4), {
    pointer: 1,
    count: 2,
    timeout: 3,
    output: 4,
  });
  assert.equal(Atomics.load(terminal.state, control.memory), 131072);
  assert.equal(Atomics.load(new BigInt64Array(request.memoryUsage!), 0), 131072n);
  memory.grow(1);
  executor.beforeFinish!();
  assert.equal(Atomics.load(terminal.state, control.memory), 196608);
  assert.equal(Atomics.load(new BigInt64Array(request.memoryUsage!), 0), 196608n);
  context.wasi.descriptors.dispose();
});

test("child memory telemetry never overwrites its parent's terminal metrics or phase", async () => {
  const terminal = new SharedBridge();
  Atomics.store(terminal.state, control.memory, 12345);
  Atomics.store(terminal.state, control.phase, 2);
  const { request, memory, context } = fixture();
  request.runtimeProcess = { data: { shellTerminal: terminal.buffer } } as NonNullable<
    ShellWorkerRequest["runtimeProcess"]
  >;
  const executor = shellExecutor(request);
  await executor.instantiated!(context);
  memory.grow(1);
  executor.beforeFinish!();
  assert.equal(Atomics.load(new BigInt64Array(request.memoryUsage!), 0), 131072n);
  assert.equal(Atomics.load(terminal.state, control.memory), 12345);
  assert.equal(Atomics.load(terminal.state, control.phase), 2);
  context.wasi.descriptors.dispose();
});

test("phase(-2) queries bridge cancellation without changing phase", (owner) => {
  const terminal = new SharedBridge();
  const { executor, context } = fixture(terminal.buffer, owner);
  const namespaces = executor.namespaces!(context);
  const phase = namespaces.shell_terminal!.phase;
  assert.equal(typeof phase, "function");
  if (typeof phase !== "function") throw new Error("Missing phase import");
  assert.equal(phase(1, 0), 1);
  assert.equal(phase(-2, 0), 0);
  terminal.interrupt();
  assert.equal(phase(-2, 0), 1);
  assert.equal(Atomics.load(terminal.state, control.phase), 1);
  context.wasi.descriptors.dispose();
});

test("the inherited shell descriptor snapshot excludes transferred preopens", () => {
  const { request, executor, context } = fixture();
  request.runtimeProcess!.bindings = [
    { fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n, preopen: "/" },
    { fd: 7, reference: 1, rightsBase: 0n, rightsInheriting: 0n },
  ];
  const namespaces = executor.namespaces!(context);
  const inherited = namespaces.shell_terminal!.inherited_fd;
  assert.equal(typeof inherited, "function");
  if (typeof inherited !== "function") throw new Error("Missing inherited_fd import");
  assert.equal(inherited(0), 7);
  assert.equal(inherited(1), -1);
  context.wasi.descriptors.dispose();
});
