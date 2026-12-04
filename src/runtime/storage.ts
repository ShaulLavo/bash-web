import type {
  Runtime,
  SharedFilesystemState,
  SharedFilesystemStateObserver,
} from "@waffle-os/runtime";
import { markStartup, type StartupObserver } from "./startup-diagnostics.ts";

type Listener = (state: SharedFilesystemState) => void;
type Observation = {
  listeners: Set<Listener>;
  previous: SharedFilesystemStateObserver | undefined;
  observer: SharedFilesystemStateObserver;
};
const observations = new WeakMap<Runtime, Observation>();

/** Separate from the shell guard: storage opening has its own budget. */
export const STORAGE_READY_TIMEOUT_MS = 60000;

type StorageWaitOptions = {
  onState?: Listener;
  onStartupStage?: StartupObserver;
};

function createObservation(runtime: Runtime): Observation {
  const listeners = new Set<Listener>();
  const previous = runtime.filesystem.onStateChange;
  const observer: SharedFilesystemStateObserver = (state) => {
    // A listener may detach itself or start another wait during notification.
    for (const receive of Array.from(listeners)) receive(state);
    return previous?.(state);
  };
  runtime.filesystem.onStateChange = observer;
  return { listeners, previous, observer };
}

function observeStorage(runtime: Runtime, listener: Listener): () => void {
  const filesystem = runtime.filesystem;
  let observation = observations.get(runtime);
  if (!observation) {
    observation = createObservation(runtime);
    observations.set(runtime, observation);
  }
  const current = observation;
  current.listeners.add(listener);
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size) return;
    // Runtime disposal revokes callback setters too. Its disposed filesystem no longer
    // emits transitions, so there is nothing to detach on that path.
    if (!runtime.disposed && filesystem.onStateChange === current.observer)
      filesystem.onStateChange = current.previous;
    if (observations.get(runtime) === current) observations.delete(runtime);
  };
}

function startStorageWait(
  runtime: Runtime,
  signal: AbortSignal,
  options: StorageWaitOptions,
  resolve: () => void,
  reject: (error: unknown) => void,
): void {
  let settled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let unobserve = () => {};
  const finish = (...failure: [] | [unknown]) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    unobserve();
    if (failure.length) return reject(failure[0]);
    markStartup(options.onStartupStage, "storage-wait-resolved");
    resolve();
  };
  const abort = () => finish(signal.reason);
  const receive = (state: SharedFilesystemState) => {
    if (settled) return;
    try {
      options.onState?.(state);
    } catch (error) {
      finish(error);
      return;
    }
    if (state.status === "ready") finish();
    else if (state.status === "failed")
      finish(state.error ?? new Error("Browser storage could not be opened."));
    else if (state.status === "disposed") finish(new Error("Browser storage was disposed."));
  };
  markStartup(options.onStartupStage, "storage-wait-requested");
  if (signal.aborted) return finish(signal.reason);
  if (runtime.disposed) return finish(new Error("Runtime is disposed"));
  unobserve = observeStorage(runtime, receive);
  signal.addEventListener("abort", abort, { once: true });
  timeout = setTimeout(
    () => finish(new Error("Browser storage did not become ready within 60 seconds.")),
    STORAGE_READY_TIMEOUT_MS,
  );
  receive(runtime.filesystem.state);
}

/**
 * Waits until the runtime's filesystem is ready. Waffle reports only opening, ready, failed and
 * disposed, so a workspace held by another tab either fails busy (`onBusy: "error"`) or stays
 * opening; both end within the opening budget.
 */
export function waitForStorage(
  runtime: Runtime,
  signal: AbortSignal,
  options: StorageWaitOptions = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) =>
    startStorageWait(runtime, signal, options, resolve, reject),
  );
}
