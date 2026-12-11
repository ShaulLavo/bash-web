import { parentPort, workerData, MessagePort } from "node:worker_threads";
import {
  installNodeWorkers,
  isCleanCompletionMessage,
  isDirtyCompletionMessage,
  liveNodeWorkers,
  stopNodeWorkers,
} from "./node-worker-host.ts";

interface WorkerBootstrapData {
  entry: string;
  pooled?: boolean;
}

interface AttachControl {
  type: "__attach";
  seq: number;
  port: MessagePort;
}

interface DetachControl {
  type: "__detach";
  seq: number;
}

type ControlMessage = AttachControl | DetachControl;

/** Kernel request id a lease uses to dispose a session its page left open; page ids are positive. */
const LEASE_DISPOSE_ID = -1;

function disposeRequestId(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as { type?: unknown; id?: unknown };
  if (record.type !== "dispose" || typeof record.id !== "number") return undefined;
  return record.id;
}

/** Whether a kernel response answers one of `ids`' pending dispose requests, and if it succeeded. */
function disposalResponse(
  message: unknown,
  ids: ReadonlySet<number>,
): { readonly id: number; readonly ok: boolean } | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as { id?: unknown; ok?: unknown };
  if (typeof record.id !== "number" || !ids.has(record.id)) return undefined;
  return { id: record.id, ok: record.ok === true };
}

interface NormalizedOptions {
  readonly capture: boolean;
  readonly once: boolean;
  readonly passive: boolean;
  readonly signal?: AbortSignal;
}

interface ListenerSpec {
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly options: NormalizedOptions;
}

type InstallSession = (scope: {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown, transfer?: readonly unknown[]): void;
}) => void;

if (!parentPort) throw new Error("Worker thread has no parent port");
const control = parentPort;
const data = workerData as WorkerBootstrapData;

function filterTransfers(transfer: readonly unknown[]): (ArrayBuffer | MessagePort)[] {
  return transfer.filter(
    (value): value is ArrayBuffer | MessagePort =>
      value instanceof ArrayBuffer || value instanceof MessagePort,
  );
}

function serializeError(seq: number, error: unknown) {
  if (error instanceof Error) {
    return {
      type: "__error",
      seq,
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    type: "__error",
    seq,
    name: "Error",
    message: String(error),
  };
}

function normalizeOptions(options?: boolean | AddEventListenerOptions): NormalizedOptions {
  if (typeof options === "boolean") {
    return { capture: options, once: false, passive: false };
  }
  return {
    capture: Boolean(options?.capture),
    once: Boolean(options?.once),
    passive: Boolean(options?.passive),
    signal: options?.signal,
  };
}

function captureFlag(options?: boolean | EventListenerOptions): boolean {
  return typeof options === "boolean" ? options : Boolean(options?.capture);
}

function pruneAborted(list: ListenerSpec[]): void {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].options.signal?.aborted) list.splice(index, 1);
  }
}

function findSpec(
  list: ListenerSpec[],
  type: string,
  listener: EventListenerOrEventListenerObject,
  capture: boolean,
): number {
  pruneAborted(list);
  return list.findIndex(
    (entry) =>
      entry.type === type && entry.listener === listener && entry.options.capture === capture,
  );
}

function invokeListener(listener: EventListenerOrEventListenerObject, event: Event): unknown {
  if (typeof listener === "function") return listener.call(globalThis, event);
  return listener.handleEvent(event);
}

installNodeWorkers();

if (!data.pooled) {
  const events = new EventTarget();
  Object.defineProperties(globalThis, {
    self: { value: globalThis, configurable: true },
    postMessage: {
      value: (message: unknown, transfer: readonly Transferable[] = []) =>
        control.postMessage(message, filterTransfers(transfer)),
      configurable: true,
    },
    addEventListener: { value: events.addEventListener.bind(events), configurable: true },
    removeEventListener: { value: events.removeEventListener.bind(events), configurable: true },
  });
  let ready = false;
  const queued: unknown[] = [];
  function dispatch(payload: unknown) {
    const event = new MessageEvent("message", { data: payload });
    const listener: unknown = Reflect.get(globalThis, "onmessage");
    if (typeof listener === "function") listener.call(globalThis, event);
    events.dispatchEvent(event);
  }
  control.on("message", (payload) => {
    if (ready) dispatch(payload);
    else queued.push(payload);
  });
  await import(data.entry);
  ready = true;
  for (const payload of queued) dispatch(payload);
  control.on("close", () => {
    void stopNodeWorkers();
  });
} else {
  let activePort: MessagePort | null = null;
  let activeSeq = 0;
  let activeDetach: (() => Promise<boolean>) | null = null;
  let activeOnPost: ((message: unknown) => void) | null = null;
  let activeTrackInvoke: ((invoke: () => unknown) => void) | null = null;
  let loadedReady = false;
  let dispatching = false;
  const importListeners: ListenerSpec[] = [];
  const activeLeaseListeners: ListenerSpec[] = [];
  const deferredAdds: ListenerSpec[] = [];
  let leaseEvents = new EventTarget();
  const wrappedCaptureListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
  const wrappedBubbleListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>();

  function removeActiveSpec(
    type: string,
    listener: EventListenerOrEventListenerObject,
    capture: boolean,
  ): void {
    const index = findSpec(activeLeaseListeners, type, listener, capture);
    if (index >= 0) activeLeaseListeners.splice(index, 1);
  }

  function wrapMessageListener(
    listener: EventListenerOrEventListenerObject,
    capture: boolean,
  ): EventListener {
    const map = capture ? wrappedCaptureListeners : wrappedBubbleListeners;
    const existing = map.get(listener);
    if (existing) return existing;
    const wrapped: EventListener = (event) => {
      const activeIndex = activeLeaseListeners.findIndex(
        (entry) =>
          entry.type === event.type &&
          entry.listener === listener &&
          entry.options.capture === capture &&
          entry.options.once,
      );
      if (activeIndex >= 0) activeLeaseListeners.splice(activeIndex, 1);
      if (activeTrackInvoke) {
        activeTrackInvoke(() => invokeListener(listener, event));
        return;
      }
      invokeListener(listener, event);
    };
    map.set(listener, wrapped);
    return wrapped;
  }

  function registerSpec(target: EventTarget, spec: ListenerSpec): void {
    if (spec.options.signal?.aborted) return;
    if (findSpec(activeLeaseListeners, spec.type, spec.listener, spec.options.capture) >= 0) return;
    activeLeaseListeners.push(spec);
    const handler =
      spec.type === "message"
        ? wrapMessageListener(spec.listener, spec.options.capture)
        : spec.listener;
    target.addEventListener(spec.type, handler, spec.options);
  }

  function freshLeaseEvents(): EventTarget {
    activeLeaseListeners.length = 0;
    const target = new EventTarget();
    pruneAborted(importListeners);
    for (const spec of importListeners) registerSpec(target, spec);
    return target;
  }

  Object.defineProperties(globalThis, {
    __bashWebPooledWorker: { value: true, configurable: true },
    self: { value: globalThis, configurable: true },
    postMessage: {
      value: (message: unknown, transfer: readonly Transferable[] = []) => {
        activeOnPost?.(message);
        activePort?.postMessage(message, filterTransfers(transfer));
      },
      configurable: true,
    },
    addEventListener: {
      value: (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (!listener) return;
        const normalized = normalizeOptions(options);
        if (normalized.signal?.aborted) return;
        const spec: ListenerSpec = { type, listener, options: normalized };
        if (!loadedReady) {
          if (findSpec(importListeners, type, listener, normalized.capture) < 0) {
            importListeners.push(spec);
          }
          return;
        }
        if (dispatching) {
          const isActive = findSpec(activeLeaseListeners, type, listener, normalized.capture) >= 0;
          if (!isActive && findSpec(deferredAdds, type, listener, normalized.capture) < 0) {
            deferredAdds.push(spec);
          }
          return;
        }
        registerSpec(leaseEvents, spec);
      },
      configurable: true,
    },
    removeEventListener: {
      value: (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) => {
        if (!listener) return;
        const capture = captureFlag(options);
        if (!loadedReady) {
          const index = findSpec(importListeners, type, listener, capture);
          if (index >= 0) importListeners.splice(index, 1);
          return;
        }
        const deferredIndex = findSpec(deferredAdds, type, listener, capture);
        if (deferredIndex >= 0) deferredAdds.splice(deferredIndex, 1);
        removeActiveSpec(type, listener, capture);
        const map = capture ? wrappedCaptureListeners : wrappedBubbleListeners;
        const handler = type === "message" ? (map.get(listener) ?? listener) : listener;
        leaseEvents.removeEventListener(type, handler, capture);
      },
      configurable: true,
    },
  });

  await import(data.entry);
  const candidate: unknown = Reflect.get(globalThis, "__bashWebInstallSession");
  const installSession =
    typeof candidate === "function" ? (candidate as InstallSession) : undefined;
  const pendingControls: ControlMessage[] = [];

  async function detach(seq: number, notifyHost: boolean): Promise<void> {
    if (activeSeq !== seq || !activePort) return;
    const port = activePort;
    const runDetach = activeDetach;
    activeDetach = null;
    port.removeAllListeners();
    const clean = runDetach ? await runDetach() : true;
    if (activeSeq === seq) {
      activePort = null;
      activeOnPost = null;
      activeTrackInvoke = null;
      deferredAdds.length = 0;
      activeLeaseListeners.length = 0;
      leaseEvents = new EventTarget();
    }
    port.unref();
    port.close();
    await stopNodeWorkers();
    if (notifyHost && clean && activeSeq === seq && liveNodeWorkers() === 0) {
      control.postMessage({ type: "__settled", seq });
    }
  }

  function attachFilesystem(
    seq: number,
    port: MessagePort,
    install: NonNullable<typeof installSession>,
  ) {
    let detached = false;
    let fsFailed = false;
    let disposedClean: boolean | null = null;
    let disposeWaiter: ((clean: boolean) => void) | null = null;
    // Pending dispose requests (either the page's own or the lease fallback) whose acks we await.
    const pendingDisposeIds = new Set<number>();
    const settleDisposal = (ok: boolean) => {
      const clean = ok && !fsFailed;
      disposedClean = clean;
      const notify = disposeWaiter;
      disposeWaiter = null;
      notify?.(clean);
    };
    const scope = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage(message: unknown, transfer: readonly unknown[] = []) {
        if (isDirtyCompletionMessage(message)) fsFailed = true;
        const disposal = disposalResponse(message, pendingDisposeIds);
        if (disposal !== undefined) {
          pendingDisposeIds.delete(disposal.id);
          if (!disposal.ok) fsFailed = true;
          if (pendingDisposeIds.size === 0) settleDisposal(!fsFailed);
        }
        if (detached || activeSeq !== seq) return;
        port.postMessage(message, filterTransfers(transfer));
      },
    };
    const triggerDispose = (resolve: (clean: boolean) => void) => {
      disposeWaiter = resolve;
      if (pendingDisposeIds.size > 0) return;
      pendingDisposeIds.add(LEASE_DISPOSE_ID);
      try {
        const data = { type: "dispose", id: LEASE_DISPOSE_ID };
        scope.onmessage?.(new MessageEvent("message", { data }));
      } catch (error) {
        pendingDisposeIds.delete(LEASE_DISPOSE_ID);
        fsFailed = true;
        disposeWaiter = null;
        control.postMessage(serializeError(seq, error));
        resolve(false);
      }
    };
    install(scope);
    activeDetach = () => {
      detached = true;
      if (pendingDisposeIds.size > 0) return new Promise<boolean>(triggerDispose);
      if (fsFailed) return Promise.resolve(false);
      if (disposedClean !== null) return Promise.resolve(disposedClean);
      return new Promise<boolean>(triggerDispose);
    };
    port.on("message", (payload) => {
      if (detached || activeSeq !== seq) return;
      const disposeId = disposeRequestId(payload);
      if (disposeId !== undefined) pendingDisposeIds.add(disposeId);
      try {
        scope.onmessage?.(new MessageEvent("message", { data: payload }));
      } catch (error) {
        if (disposeId !== undefined) pendingDisposeIds.delete(disposeId);
        fsFailed = true;
        control.postMessage(serializeError(seq, error));
        if (disposeId !== undefined && pendingDisposeIds.size === 0) settleDisposal(false);
      }
    });
  }

  function attachStandard(seq: number, port: MessagePort) {
    let inFlight = 0;
    let receivedMessages = 0;
    let cleanExits = 0;
    let dirtyCompletion = false;
    let errored = false;
    let detaching = false;
    let idleWaiter: (() => void) | null = null;
    const finishOne = () => {
      inFlight -= 1;
      if (inFlight === 0 && idleWaiter) {
        const notify = idleWaiter;
        idleWaiter = null;
        notify();
      }
    };
    const failLease = (error: unknown) => {
      errored = true;
      if (activeSeq === seq) {
        control.postMessage(serializeError(seq, error));
      }
    };
    const runTracked = (invoke: () => unknown) => {
      inFlight += 1;
      let outcome: unknown;
      try {
        outcome = invoke();
      } catch (error) {
        failLease(error);
        finishOne();
        return;
      }
      Promise.resolve(outcome).catch(failLease).finally(finishOne);
    };
    activeTrackInvoke = runTracked;
    activeOnPost = (message: unknown) => {
      if (isDirtyCompletionMessage(message)) dirtyCompletion = true;
      else if (isCleanCompletionMessage(message)) cleanExits += 1;
    };
    activeDetach = async () => {
      detaching = true;
      if (inFlight > 0) {
        await new Promise<void>((resolve) => {
          idleWaiter = resolve;
        });
      }
      return !errored && !dirtyCompletion && receivedMessages === 1 && cleanExits === 1;
    };
    port.on("message", (payload) => {
      if (detaching || activeSeq !== seq) return;
      receivedMessages += 1;
      const event = new MessageEvent("message", { data: payload });
      const onmessage: unknown = Reflect.get(globalThis, "onmessage");
      dispatching = true;
      try {
        if (typeof onmessage === "function") {
          runTracked(() => onmessage.call(globalThis, event));
        }
        leaseEvents.dispatchEvent(event);
      } finally {
        dispatching = false;
        const added = deferredAdds.splice(0, deferredAdds.length);
        for (const spec of added) registerSpec(leaseEvents, spec);
      }
    });
  }

  let controlChain: Promise<void> = Promise.resolve();

  function enqueueControl(message: ControlMessage) {
    controlChain = controlChain.then(async () => {
      if (message.type === "__detach") {
        await detach(message.seq, true);
        return;
      }
      if (activePort) await detach(activeSeq, false);
      activeSeq = message.seq;
      activePort = message.port;
      activeOnPost = null;
      activeTrackInvoke = null;
      deferredAdds.length = 0;
      leaseEvents = freshLeaseEvents();
      if (installSession) attachFilesystem(message.seq, message.port, installSession);
      else attachStandard(message.seq, message.port);
    });
  }

  control.on("message", (message: ControlMessage) => {
    if (loadedReady) enqueueControl(message);
    else pendingControls.push(message);
  });
  loadedReady = true;
  for (const message of pendingControls) enqueueControl(message);
  control.on("close", () => {
    // The control port is closed, so no host is left to answer. A failure here stays an
    // unhandled rejection, which ends the worker thread loudly, as it did before.
    void (async () => {
      try {
        await detach(activeSeq, false);
      } finally {
        await stopNodeWorkers();
      }
    })();
  });
}
