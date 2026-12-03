import type { TestContext } from "node:test";
import { createRuntime, type RuntimeOptions } from "@waffle-os/runtime";
import { installFilesystemWorker } from "@waffle-os/runtime/adapter/worker";
import {
  BrowserProcessBroker,
  type BrowserProcessBrokerOptions,
} from "@waffle-os/runtime/adapter/host";

// Only the browser Worker boundary is local: Waffle's real kernel worker runs on this thread
// behind a MessageChannel. The runtime, reservation ledger, filesystem protocol and process
// broker keep their public ownership paths.
export class FilesystemWorker extends EventTarget implements Worker {
  onerror: Worker["onerror"] = null;
  private readonly channel = new MessageChannel();

  constructor() {
    super();
    installFilesystemWorker(this.channel.port1);
  }

  get onmessage(): Worker["onmessage"] {
    return this.channel.port2.onmessage as Worker["onmessage"];
  }

  set onmessage(listener: Worker["onmessage"]) {
    this.channel.port2.onmessage = listener as MessagePort["onmessage"];
  }

  get onmessageerror(): Worker["onmessageerror"] {
    return this.channel.port2.onmessageerror as Worker["onmessageerror"];
  }

  set onmessageerror(listener: Worker["onmessageerror"]) {
    this.channel.port2.onmessageerror = listener as MessagePort["onmessageerror"];
  }

  postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
    this.channel.port2.postMessage(message, transfer as Transferable[]);
  }

  terminate() {
    this.channel.port1.close();
    this.channel.port2.close();
  }
}

export function createFixtureRuntime(context: TestContext, options: RuntimeOptions = {}) {
  const previousWorker = globalThis.Worker;
  globalThis.Worker = FilesystemWorker;
  try {
    const runtime = createRuntime({
      ...options,
      filesystem: options.filesystem,
      workers: { fs: "https://fixture.test/fs-worker.js", ...options.workers },
    });
    context.after(() => runtime.dispose());
    return runtime;
  } finally {
    globalThis.Worker = previousWorker;
  }
}

export async function createFixtureBroker(
  context: TestContext,
  options: Omit<BrowserProcessBrokerOptions, "reservations">,
) {
  let broker: BrowserProcessBroker | undefined;
  let createBroker:
    | ((options: Omit<BrowserProcessBrokerOptions, "reservations">) => BrowserProcessBroker)
    | undefined;
  const runtime = createFixtureRuntime(context, {
    processHost(owned) {
      createBroker = (overrides) => new BrowserProcessBroker({ ...owned, ...overrides });
      broker = new BrowserProcessBroker({ ...owned, ...options });
      return broker;
    },
  });
  const service = await runtime.processes();
  if (!broker || !createBroker) throw new Error("Runtime did not activate its process host");
  return { runtime, broker, service, createBroker };
}
