import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { attachTerminal } from "@waffle-os/runtime/adapter/worker";
import {
  claimTerminalAuthority,
  createTerminalInput,
  createTerminalInputPolicy,
  createTerminalSession,
  pushTerminalInput,
  terminalControls,
  type TerminalResult,
} from "@waffle-os/runtime/adapter/host";
import { DescriptorTable } from "@waffle-os/runtime/adapter/worker";
import { claimOutcome, readOutcome } from "@waffle-os/runtime/adapter/host";
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "@waffle-os/runtime/adapter/host";
import { WorkerProcessClient } from "@waffle-os/runtime/adapter/worker";
import { SharedBridge, control } from "../bridge";
import { createShellTerminals } from "./terminal-endpoints";
import { createTerminalAdmission, quiesceTerminal } from "./terminal-admission";
import { terminalGuest } from "../../tests/helpers/terminal-wasi-guest";

function must<T>(result: TerminalResult<T>): T {
  if (result.kind === "error") throw new Error(result.code);
  return result.value;
}

function terminalSession(context: TestContext) {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const input = createTerminalInput();
  const display = createTerminalSession({
    controller: root,
    geometry: { columns: 80, rows: 24 },
  });
  context.after(() => display.close("disposed"));
  const policy = createTerminalInputPolicy({ input });
  const authority = must(
    claimTerminalAuthority({
      identity: display.identity,
      process: root,
      checkActive() {},
      policy,
    }),
  );
  const editor = must(authority.createGroup({ initialMode: "raw" }));
  const member = must(authority.admitExisting({ group: editor, pid: root.pid }));
  const lease = must(authority.acquire({ group: editor, expected: null }));
  const attachment = attachTerminal({
    context: member.context,
    process: root,
    checkActive() {},
    policy,
  });
  context.after(() => attachment.dispose());
  return { root, input, display, authority, editor, member, attachment, lease };
}

function rootTerminals(context: TestContext, session: ReturnType<typeof terminalSession>) {
  const { root, input, display } = session;
  root.data = { terminalContext: display.inherit(), terminalInput: input.buffer };
  const bridge = new SharedBridge();
  bridge.publishPrompt(0);
  const terminals = createShellTerminals(
    { runtimeProcess: root },
    bridge.buffer,
    createTerminalAdmission(),
    bridge,
    () => {},
  );
  assert.ok(terminals);
  context.after(() => terminals.dispose());
  return { bridge, terminals };
}

test("an idle prompt requests raw mode once instead of on every host call", (context) => {
  const { bridge, terminals } = rootTerminals(context, terminalSession(context));
  terminals.ready();
  terminals.phase(1);
  const wakes = () => Atomics.load(bridge.state, control.wake);
  const idle = wakes();
  // An idle reactor can poll repeatedly without changing terminal mode.
  for (let call = 0; call < 32; call++) terminals.prepare();
  assert.equal(wakes(), idle, "an idle prompt must not wake the page on every host call");

  Atomics.store(bridge.state, control.cancel, 2);
  terminals.prepare();
  assert.equal(Atomics.load(bridge.state, control.cancel), 2, "discard still in progress");
  Atomics.store(bridge.state, control.cancel, 1);
  terminals.prepare();
  assert.equal(
    Atomics.load(bridge.state, control.cancel),
    0,
    "the prompt acknowledges the discard",
  );

  const controls = terminalControls(terminals.resolve(0))!;
  terminals.phase(2);
  assert.equal(must(controls.snapshot()).mode, "cooked");
  terminals.phase(1);
  assert.equal(must(controls.snapshot()).mode, "raw", "each new prompt requests raw mode");
});

test("a prompt read leaves queued command input in the shared terminal", (context) => {
  const session = terminalSession(context);
  const { bridge, terminals } = rootTerminals(context, session);
  terminals.ready();
  terminals.phase(1);
  const endpoint = terminals.resolve(0);
  const input = new TextEncoder().encode("read value\rqueued input\n");
  assert.equal(must(pushTerminalInput(session.display, session.input, input)), input.length);
  const bytes = new Uint8Array(256);
  const count = endpoint.tryRead!([bytes]);
  const decoder = new TextDecoder();
  assert.equal(decoder.decode(bytes.subarray(0, count)), "read value\r");

  Atomics.store(bridge.state, control.phase, 2);
  terminals.phase(2);
  const payload = endpoint.tryRead!([bytes]);
  assert.equal(decoder.decode(bytes.subarray(0, payload)), "queued input\n");
});

for (const operation of ["readiness", "tryRead"] as const) {
  test(`a prompt pending behind an external group resumes typing through ${operation}`, (context) => {
    const session = outputMember(context);
    const { root, input, display, authority, child, lease } = session;
    const { bridge, terminals } = rootTerminals(context, session);
    terminals.ready();
    terminals.phase(2);
    const external = must(authority.createGroup({ initialMode: "raw" }));
    const externalMember = must(authority.admitExisting({ group: external, pid: child.pid }));
    const externalLease = must(authority.transfer({ from: lease, to: external }));
    const restored = must(authority.createGroup({ initialMode: "cooked" }));
    must(authority.admitExisting({ group: restored, pid: root.pid }));
    bridge.publishPrompt(0);
    terminals.phase(1);
    must(authority.transfer({ from: externalLease, to: restored }));
    must(authority.removeMember(externalMember.member));
    must(authority.retireGroup({ group: external, reason: "completed" }));
    const endpoint = terminals.resolve(0);
    const controls = terminalControls(endpoint)!;
    assert.equal(must(controls.snapshot()).mode, "cooked", "raw mode waits for root selection");
    if (operation === "readiness") endpoint.readiness();
    if (operation === "tryRead") endpoint.tryRead!([new Uint8Array(1)]);
    assert.equal(must(controls.snapshot()).mode, "raw");
    assert.equal(must(pushTerminalInput(display, input, Uint8Array.of(65))), 1);
    assert.equal(endpoint.readiness().readable, true, "typing is readable without Enter");
    const byte = new Uint8Array(1);
    assert.equal(endpoint.tryRead!([byte]), 1);
    assert.equal(byte[0], 65);
  });
}

for (const target of [1, 2] as const) {
  test(`session terminal target ${target} preserves FD_READ and the shared fd0 input cursor`, (context) => {
    const { input, display, attachment } = terminalSession(context);
    const guest = terminalGuest({
      0: attachment.resolve(0),
      1: attachment.resolve(1),
      2: attachment.resolve(2),
    });
    context.after(() => guest.wasi.descriptors.dispose());
    const descriptor = guest.wasi.descriptors.get(target)!;
    const endpoint = descriptor.resource;
    assert.ok(endpoint.kind === "terminal");
    assert.equal(endpoint.readiness().readable, false);
    const keys = Uint8Array.of(65, 66, 67);
    assert.equal(must(pushTerminalInput(display, input, keys)), 3);
    assert.equal(endpoint.readiness().readable, true);
    assert.deepEqual(guest.poll(target), { error: 0, nbytes: 3n, flags: 0 });
    assert.equal(guest.io("fd_read", 0, 1), 0);
    assert.equal(guest.bytes[256], 65);
    assert.deepEqual(guest.poll(target), { error: 0, nbytes: 2n, flags: 0 });
    assert.notEqual(descriptor.rightsBase & 2n, 0n);
    assert.equal(
      guest.io("fd_read", target, 1),
      0,
      "read-capable terminal shares the input cursor",
    );
    assert.equal(guest.bytes[256], 66);
    assert.equal(guest.io("fd_read", 0, 1), 0);
    assert.equal(guest.bytes[256], 67);
    assert.equal(input.available(), 0);
    assert.equal(endpoint.readiness().readable, false);
    assert.equal(must(pushTerminalInput(display, input, Uint8Array.of(68))), 1);
    descriptor.rightsBase &= ~2n;
    assert.equal(guest.io("fd_read", target, 1), 76, "FD_READ denial leaves the input untouched");
    assert.equal(input.available(), 1);
    guest.wasi.descriptors.close(target);
    assert.equal(guest.io("fd_read", target, 1), 8, "closed terminal descriptors stay closed");
    assert.equal(input.available(), 1);
    assert.equal(guest.io("fd_read", 0, 1), 0);
    assert.equal(guest.bytes[256], 68);
    assert.equal(input.available(), 0);
  });
}

function outputMember(context: TestContext) {
  const session = terminalSession(context);
  const descriptors = new DescriptorTable();
  context.after(() => descriptors.dispose());
  let child: WorkerProcessTransport | undefined;
  const unexpected = (): never => {
    throw new Error("No descriptor transfer in this membership fixture");
  };
  const client = new WorkerProcessClient({
    transport: session.root,
    descriptors,
    codec: { import: unexpected, export: unexpected, discard: unexpected },
    postMessage(message) {
      if (message.operation === "spawn") child = message.transport;
    },
  });
  const pid = client.spawn(session.root.pid, {
    executable: "/owned-terminal-member",
    argv: [],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
  });
  assert.ok(child);
  const admitted = must(session.authority.admitExisting({ group: session.editor, pid }));
  child.data = {
    terminalContext: admitted.context,
    terminalInput: session.input.buffer,
  };
  return {
    ...session,
    lease: admitted.lease ?? session.lease,
    child,
    bridge: new SharedBridge(),
    admission: createTerminalAdmission(),
  };
}

for (const target of [1, 2] as const) {
  test(`member retirement during fd${target} output leaves the root session readable`, (context) => {
    const { root, child, input, display, authority, attachment, bridge, admission } =
      outputMember(context);
    const retired = new Error("Member retired after Waffle's active check");
    let armed = false;
    let checks = 0;
    const checkActive = () => {
      if (!armed || ++checks <= 2) return;
      claimOutcome(workerProcessState(child).signals.outcome, { kind: "signaled", code: 2 });
      throw retired;
    };
    const terminals = createShellTerminals(
      { runtimeProcess: child },
      bridge.buffer,
      admission,
      undefined,
      checkActive,
    );
    assert.ok(terminals);
    context.after(() => terminals.dispose());
    terminals.ready();
    must(pushTerminalInput(display, input, Uint8Array.of(65)));
    armed = true;
    assert.throws(() => terminals.resolve(target).tryWrite!([Uint8Array.of(90)]), retired);
    assert.equal(readOutcome(workerProcessState(root).signals.outcome), null);
    const byte = new Uint8Array(1);
    assert.equal(attachment.resolve(0).tryRead!([byte]), 1, "child retirement is not root EOF");
    assert.equal(byte[0], 65);
    assert.equal(authority.createGroup({ initialMode: "raw" }).kind, "ok");
  });

  test(`fd${target} policy output stays fenced after admission revocation`, async (context) => {
    const { child, input, display, authority, attachment, bridge, admission } =
      outputMember(context);
    const terminals = createShellTerminals(
      { runtimeProcess: child },
      bridge.buffer,
      admission,
      undefined,
      () => {},
    );
    assert.ok(terminals);
    context.after(() => terminals.dispose());
    terminals.ready();
    must(pushTerminalInput(display, input, Uint8Array.of(65)));
    assert.equal(await quiesceTerminal(admission), true);
    const endpoint = terminals.resolve(target);
    assert.equal(endpoint.tryWrite!([Uint8Array.of(90)]), -29);
    assert.equal(endpoint.readiness().writable, false);
    assert.equal(bridge.drain().length, 0, "revoked output never reaches the shell ring");
    assert.equal(Atomics.load(new Int32Array(admission.state), 1), 0);
    assert.equal(attachment.resolve(0).tryRead!([new Uint8Array(1)]), 1);
    assert.equal(authority.createGroup({ initialMode: "raw" }).kind, "ok");
  });
}
