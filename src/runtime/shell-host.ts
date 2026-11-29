// Adapted from brush-web src/runtime/browser-runtime.ts at a2a4e96.
// Root launch/outcome fencing originally follows bun-wasm web/src/runner.ts at
// 8d3d416aa9cb23718ed3487a33d0b06e8e373672. This adapter no longer creates an FS,
// broker or supervisor: the supplied Waffle Runtime is their sole page owner.
import type { MemoryDeclaration, ProcessService, Runtime } from "@waffle-os/runtime";
import { compileShellModule } from "./shell-memory";
import { captureShellWorkerStop } from "./native-stop";
import { markStartup, type StartupObserver } from "./startup-diagnostics";
import { claimOutcome, readOutcome } from "@waffle-os/runtime/proc/outcome";
import { waitStatus } from "@waffle-os/runtime/proc/wait-status";
import {
  createWorkerProcessTransport,
  workerProcessSlots,
  workerProcessState,
} from "@waffle-os/runtime/proc/worker-client";
import { SharedBridge, control } from "../bridge";
import type { BashWasmAsset, RuntimeExit, RuntimeProcess, ShellOptions } from "../shell";
import {
  observeProcessMessage,
  observeProcessService,
  observeRoot,
  observeSupervisor,
} from "./diagnostics";
import { processDirectoryCapacity } from "./limits";
import {
  attachTerminal,
  createTerminalAdmission,
  quiesceTerminal,
  revokeTerminal,
} from "./terminal-admission";
import { guestLauncher, waitForShellWorkers } from "./worker-launcher";
import type { ShellWorkerRequest, ShellWorkerMessage } from "./worker";
import { createTerminalController } from "./terminal-controller";
import type { PromptHost } from "./prompt-host";

const executable = "/programs/shell-engine.wasm";
interface Registration {
  wasmUrl: string;
  workerUrl: string;
  integrity?: Pick<BashWasmAsset, "sha256" | "bytes">;
  module(observer?: StartupObserver): Promise<{
    module: WebAssembly.Module;
    size: number;
    memory: readonly MemoryDeclaration[];
  }>;
  initialize(observer?: StartupObserver): Promise<void>;
}
const registrations = new WeakMap<Runtime, Registration>();
function interruptTerminal(terminal: SharedBridge) {
  if (terminal.cancelled()) return;
  terminal.interrupt();
  terminal.discardInput();
}
/** Internal adapter admission for embeddings/tests; does not launch a root or load assets. */
export function registerShell(
  runtime: Runtime,
  options: ShellOptions,
): Registration | Promise<Registration> {
  if (runtime.disposed) throw new Error("Runtime is disposed");
  if (options.wasm && options.wasmUrl !== undefined)
    throw new Error("Pass a shell guest descriptor or a WASM URL.");
  if (options.wasm || options.wasmUrl !== undefined || registrations.has(runtime))
    return registerResolvedShell(runtime, options);
  return import("bash-web/guest").then(({ shellGuest }) => {
    options.signal?.throwIfAborted();
    if (runtime.disposed) throw new Error("Runtime is disposed");
    return registerResolvedShell(runtime, options, shellGuest);
  });
}

function registerResolvedShell(
  runtime: Runtime,
  options: ShellOptions,
  bundled?: BashWasmAsset,
): Registration {
  const existing = registrations.get(runtime);
  const guest = options.wasm ?? bundled;
  const guestUrl = options.wasm?.url ?? options.wasmUrl;
  const integrity = guest === undefined ? undefined : { sha256: guest.sha256, bytes: guest.bytes };
  const base = globalThis.document?.baseURI ?? import.meta.url;
  const selected = guestUrl ?? existing?.wasmUrl ?? bundled?.url;
  if (selected === undefined) throw new Error("Missing shell guest URL");
  const wasmUrl = new URL(selected, base).href;
  // This is a bundled JavaScript asset, not raw TypeScript disguised as a Worker URL.
  // Package preparation emits it; embeddings may supply their own emitted worker URL.
  const workerUrl = new URL(
    options.workerUrl ??
      existing?.workerUrl ??
      new URL("../../dist/shell-worker.js", import.meta.url),
    base,
  ).href;
  if (existing) {
    if (existing.wasmUrl !== wasmUrl || existing.workerUrl !== workerUrl)
      throw new Error("Shell adapters on one Runtime must use the same worker and guest URLs");
    if (
      guestUrl !== undefined &&
      (existing.integrity?.sha256 !== integrity?.sha256 ||
        existing.integrity?.bytes !== integrity?.bytes)
    )
      throw new Error("Shell adapters on one Runtime must use the same guest integrity metadata");
    return existing;
  }
  const registration = createRegistration(runtime, wasmUrl, workerUrl, integrity);
  registrations.set(runtime, registration);
  return registration;
}

async function verifyIntegrity(
  bytes: ArrayBuffer,
  integrity: NonNullable<Registration["integrity"]>,
) {
  if (bytes.byteLength !== integrity.bytes) throw new Error("Shell WASM byte count does not match");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (sha256 !== integrity.sha256) throw new Error("Shell WASM SHA-256 does not match");
}

function createRegistration(
  runtime: Runtime,
  wasmUrl: string,
  workerUrl: string,
  integrity: Registration["integrity"],
): Registration {
  // Share successful loads and in-flight attempts, but let a later explicit caller
  // try again after failure. An individual facade never retries its own startup.
  let loaded: ReturnType<Registration["module"]> | undefined;
  const module = (observer?: StartupObserver) => {
    if (!loaded) {
      const attempt = (async () => {
        markStartup(observer, "shell-wasm-fetch-requested");
        const response = await fetch(wasmUrl);
        markStartup(observer, "shell-wasm-fetch-resolved");
        if (!response.ok) throw new Error(`Shell executable fetch failed (${response.status})`);
        markStartup(observer, "shell-wasm-body-requested");
        const bytes = await response.arrayBuffer();
        markStartup(observer, "shell-wasm-body-resolved");
        if (integrity) await verifyIntegrity(bytes, integrity);
        markStartup(observer, "shell-wasm-compile-requested");
        const compiled = await compileShellModule(bytes);
        markStartup(observer, "shell-wasm-compile-resolved");
        return { ...compiled, size: bytes.byteLength };
      })();
      loaded = attempt;
      void attempt.catch(() => {
        if (loaded === attempt) loaded = undefined;
      });
    }
    return loaded;
  };
  let removeAdapter: (() => void) | undefined;
  let removeProgram: (() => void) | undefined;
  try {
    removeAdapter = runtime.registerAdapter("bash-web:preview1", guestLauncher(runtime, workerUrl));
    // This package's own cooperative Rust guest checks the runtime signal ABI. Foreign
    // programs are registered by their packages, using the runtime's admission rules.
    removeProgram = runtime.registerProgram(executable, {
      adapter: "bash-web:preview1",
      module: () => module().then((value) => value.module),
      cooperative: true,
    });
  } catch (error) {
    removeProgram?.();
    removeAdapter?.();
    throw error;
  }
  let initialized: Promise<void> | undefined;
  const filesystem = () => {
    if (runtime.disposed) throw new Error("Runtime is disposed");
    return runtime.filesystem;
  };
  return {
    wasmUrl,
    workerUrl,
    integrity,
    module,
    initialize(observer) {
      if (initialized) return initialized;
      const attempt = (async () => {
        const directories = [
          ["home", "/home/guest"],
          ["tmp", "/tmp"],
          ["bin", "/bin"],
          ["programs", "/programs"],
        ] as const;
        await Promise.all(
          directories.map(async ([name, directory]) => {
            markStartup(observer, `shell-${name}-mkdir-requested`);
            await filesystem().mkdirp(directory);
            markStartup(observer, `shell-${name}-mkdir-resolved`);
          }),
        );
        markStartup(observer, "shell-executable-lookup-requested");
        const exists = await filesystem().lookup(executable);
        markStartup(observer, "shell-executable-lookup-resolved");
        if (!exists) {
          markStartup(observer, "shell-executable-write-requested");
          await filesystem().writeFile(executable, new Uint8Array());
          markStartup(observer, "shell-executable-write-resolved");
        }
        markStartup(observer, "shell-filesystem-drain-requested");
        await filesystem().drain();
        markStartup(observer, "shell-filesystem-drain-resolved");
      })();
      initialized = attempt;
      void attempt.catch(() => {
        if (initialized === attempt) initialized = undefined;
      });
      return attempt;
    },
  };
}

/** Pages without a prompt provider never load the prompt host. */
function importPromptHost(options: ShellOptions) {
  if (options.script !== undefined || !options.prompt) return Promise.resolve(undefined);
  return import("./prompt-host");
}

function shellArguments(options: ShellOptions, promptHost: PromptHost | undefined): string[] {
  if (options.script !== undefined) return ["shell-engine", "-c", options.script];
  return ["shell-engine", "-i"].concat(
    options.lineEditor ? ["--line-editor", options.lineEditor.mode] : [],
    promptHost ? ["--prompt-host"] : [],
  );
}

export async function startShell(
  options: ShellOptions,
  terminal: SharedBridge,
): Promise<RuntimeProcess> {
  const runtime = options.runtime;
  options.signal?.throwIfAborted();
  const selected = registerShell(runtime, options);
  if (selected instanceof Promise) void selected.catch(() => {});
  const promptModule = importPromptHost(options);
  void promptModule.catch(() => {});
  const filesystem = runtime.filesystem.fork();
  const { port: _port, ...identity } = filesystem;
  const cwd = options.cwd ?? "/home/guest";
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
    capacity: processDirectoryCapacity,
    cwd,
  });
  const state = workerProcessState(transport);
  const stopWorker = captureShellWorkerStop(transport);
  const admission = createTerminalAdmission();
  attachTerminal(admission, terminal.buffer);
  const workerData = {
    filesystem: identity,
    shellTerminal: terminal.buffer,
    terminalAdmission: admission,
  };
  transport.data = workerData;
  const memory = new SharedArrayBuffer(8);
  const observation = observeRoot(runtime, transport, memory);
  const tryTerminal = (bytes: Uint8Array): number => {
    const accepted = terminal.tryWrite([bytes]);
    return accepted < 0 ? 0 : accepted;
  };
  const writeTerminal = (fd: 1 | 2, bytes: Uint8Array): number => {
    const accepted = tryTerminal(bytes);
    const retained = accepted < 0 ? 0 : Math.min(accepted, bytes.length);
    const dropped = bytes.length - retained;
    if (dropped) {
      observation.dropped(dropped);
      console.error(`bash-web terminal output dropped ${dropped} bytes on fd ${fd}`);
    }
    return accepted;
  };
  let service: ProcessService | undefined;
  const stopDrain = terminal.onOutputDrained(() => {
    if (runtime.disposed || !service) return;
    service.outputDrained(state.pid);
  });
  let worker: Worker | undefined;
  let acknowledged = false;
  let finished = false;
  let accepted = false;
  let retired = false;
  let physicallyStopped: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let unobserveExit = () => {};
  let release = () => {};
  let terminalController: ReturnType<typeof createTerminalController> | undefined;
  let promptHost: PromptHost | undefined;
  let resolveDone!: (result: RuntimeExit) => void;
  const done = new Promise<RuntimeExit>((resolve) => {
    resolveDone = resolve;
  });
  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  void started.catch(() => {});
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => {});
  const abort = () => {
    rejectAbort(options.signal!.reason);
  };
  const pending = async <T>(task: () => Promise<T>): Promise<T> => {
    options.signal?.throwIfAborted();
    const value = await Promise.race([task(), aborted]);
    options.signal?.throwIfAborted();
    return value;
  };
  const startupTask = async <T>(
    name: "registration" | "module" | "processes",
    task: () => Promise<T>,
  ): Promise<T> => {
    markStartup(options.onStartupStage, `shell-${name}-requested`);
    options.signal?.throwIfAborted();
    if (runtime.disposed) throw new Error("Runtime is disposed");
    const value = await task();
    options.signal?.throwIfAborted();
    if (!runtime.disposed) markStartup(options.onStartupStage, `shell-${name}-resolved`);
    return value;
  };
  const killOwnedJobs = () => {
    const jobs = new Set(
      workerProcessSlots(transport)
        .map((slot) => workerProcessState(transport, slot))
        .filter((process) => !readOutcome(process.signals.outcome))
        .map((process) => process.job),
    );
    return Array.from(jobs, (job) => service!.killJob(job, 9));
  };
  const physicallyStop = () =>
    (physicallyStopped ??= (async () => {
      unobserveExit();
      await terminalController?.quiesce();
      await quiesceTerminal(admission);
      await stopWorker(worker);
      filesystem.port.close();
      if (accepted && !runtime.disposed) service!.rootStopped(state.pid);
      observation.stopped();
      if (!accepted || retired) {
        stopDrain();
        observation.retired();
        terminalController?.retired();
      }
      release();
    })());
  const clean = () => {
    if (runtime.disposed) return Promise.resolve(); // Runtime now owns the physical fence/stop.
    return (cleanup ??= (async () => {
      if (accepted) {
        const selected = readOutcome(state.signals.outcome);
        await service!.rootExit(state.pid, selected ? waitStatus(selected) : 1);
      } else if (acknowledged || !worker) runtime.filesystem.reap(identity);
      else await runtime.filesystem.quiesce(identity);
      await physicallyStop();
    })());
  };
  const finish = (result: RuntimeExit, ack = false, signal?: number) => {
    if (finished) return;
    finished = true;
    acknowledged = ack;
    const winner = claimOutcome(
      state.signals.outcome,
      signal === undefined
        ? { kind: "exited", code: result.code }
        : { kind: "signaled", code: signal },
    );
    const status = waitStatus(winner);
    terminalController?.stop();
    promptHost?.stop();
    if (Atomics.load(terminal.state, control.phase) !== 4) {
      Atomics.store(terminal.state, control.status, status);
      Atomics.store(terminal.state, control.phase, result.error ? 4 : 3);
      terminal.signal();
    }
    if (result.error) rejectStarted(new Error(result.error));
    else resolveStarted();
    resolveDone({ ...result, code: status });
    if (ack && !runtime.disposed) runtime.filesystem.reap(identity);
    void clean().catch((error) => console.error("Shell root cleanup failed", error));
  };
  const revoke = () => {
    revokeTerminal(admission);
    rejectAbort(new Error("Runtime is disposed"));
    finish({ code: 137, error: "Runtime was disposed" }, false, 9);
  };
  const signalFailure = (error: unknown) => finish({ code: 1, error: String(error) });
  const interruptForeground = () => {
    interruptTerminal(terminal);
    const jobs = terminalController?.foregroundJobs();
    if (!jobs) return false;
    for (const job of jobs) void service!.killJob(job, 2).catch(signalFailure);
    return true;
  };
  const sendSignal = (signal: 2 | 9) => {
    if (finished || runtime.disposed) return;
    if (signal === 2 && interruptForeground()) return;
    void service!.kill(state.pid, signal).catch(signalFailure);
  };
  // SIGWINCH to the shell itself, never a job. Best effort: a wake that loses a race
  // with the shell's exit leaves nothing to redraw.
  const wakePrompt = () => {
    if (finished || runtime.disposed) return;
    void service!.kill(state.pid, 28).catch(() => {});
  };
  try {
    options.signal?.addEventListener("abort", abort, { once: true });
    options.signal?.throwIfAborted();
    // Accepted synchronously, before fetch, FS initialization, or lazy process admission.
    release = runtime.retainConsumer({ filesystem: identity, revoke, stop: physicallyStop });
    terminalController = createTerminalController(runtime, transport, terminal, signalFailure);
    transport.data = { ...workerData, ...terminalController.metadata };
    const registration = selected instanceof Promise ? await pending(() => selected) : selected;
    const [, [loaded, promptHosting], processes] = await pending(() =>
      Promise.all([
        startupTask("registration", () => registration.initialize(options.onStartupStage)),
        startupTask("module", () =>
          Promise.all([registration.module(options.onStartupStage), promptModule]),
        ),
        startupTask("processes", () => runtime.processes()),
      ]),
    );
    if (runtime.disposed) throw new Error("Runtime is disposed");
    service = processes;
    terminalController.bind(service);
    observeProcessService(runtime, service);
    markStartup(options.onStartupStage, "shell-root-adopt-requested");
    await service.adoptRuntimeRoot(transport, {
      memory: loaded.memory,
      filesystem: identity,
      prepareDescendant: terminalController.prepareDescendant,
      acknowledged: () => acknowledged,
      tryOutput: (_fd, bytes) => tryTerminal(bytes),
      async quiesce() {
        await terminalController?.quiesce();
        await quiesceTerminal(admission);
      },
      stop: physicallyStop,
      wake: () => terminal.signal(),
      retired() {
        retired = true;
        stopDrain();
        observation.retired();
        terminalController?.retired();
      },
    });
    markStartup(options.onStartupStage, "shell-root-adopt-resolved");
    accepted = true;
    // Admission may already own this transport when its promise settles. Join it before
    // observing cancellation so cleanup cannot race a late broker acceptance.
    options.signal?.throwIfAborted();
    markStartup(options.onStartupStage, "shell-supervisor-requested");
    const supervisor = await pending(() => service!.ready());
    markStartup(options.onStartupStage, "shell-supervisor-resolved");
    observeSupervisor(runtime, supervisor);
    if (runtime.disposed) throw new Error("Runtime is disposed");
    // Waffle already owns process completion. Observe its exit event instead of
    // running a second page timer for every idle shell root.
    unobserveExit = supervisor.onChildExit((event) => {
      terminalController?.exited(event.pid);
      if (event.pid !== state.pid) return;
      if (event.result.kind === "signaled")
        finish({ code: event.result.status }, false, event.result.code);
      else finish({ code: waitStatus(event.result) }, false);
    });
    const settled = readOutcome(state.signals.outcome);
    if (settled?.kind === "signaled") {
      finish({ code: settled.status }, false, settled.code);
      await clean();
      throw new Error("Shell stopped before worker startup");
    }
    const env = {
      HOME: "/home/guest",
      USER: "guest",
      PATH: "/bin",
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      ...options.env,
      PWD: cwd,
    };
    promptHost = promptHosting?.startPromptHost({
      provider: options.prompt!,
      terminal,
      lineEditor: options.lineEditor,
      cwd,
      env,
      wake: wakePrompt,
    });
    worker = service.takeWorker(registration.workerUrl);
    worker.onmessage = ({ data: message }: MessageEvent<ShellWorkerMessage>) => {
      if (runtime.disposed) return;
      if (message.type === "shared-control-allocation") {
        service!.rootControlAllocated(state.pid, message.buffer);
        return;
      }
      if (finished) {
        if (message.type === "runtime-proc") service!.rejectRuntimeMessage(message, state.pid);
        return;
      }
      const selected = readOutcome(state.signals.outcome);
      if (message.type === "runtime-proc") {
        if (selected?.kind === "signaled") service!.rejectRuntimeMessage(message, state.pid);
        else {
          observeProcessMessage(runtime, message);
          void service!
            .runtimeMessage(message, state.pid)
            .catch((error) => finish({ code: 1, error: String(error) }));
        }
      } else if (message.type === "exit") finish({ code: message.code }, true, message.signal);
      else if (message.type === "error")
        finish({ code: message.code, error: message.message }, true);
      else if (message.type === "cleanup-error")
        finish({ code: message.code, error: message.message }, false, message.signal);
      else if (message.type === "default-signal")
        finish({ code: 128 + message.signal }, false, message.signal);
      else if (selected?.kind === "signaled")
        finish({ code: selected.status }, false, selected.code);
      else if (message.type === "interrupt-delegated")
        terminalController?.interruptDelegated(message.generation);
      else if (message.type === "phase" && message.name === "instantiate") resolveStarted();
      else if (message.type === "stdout" || message.type === "stderr")
        writeTerminal(message.type === "stderr" ? 2 : 1, message.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish({ code: 1, error: `Shell worker failed: ${event.message}` });
    };
    worker.onmessageerror = () =>
      finish({ code: 1, error: "Shell worker message could not be decoded" });
    const request: ShellWorkerRequest = {
      controlGrant: service.rootControlGrant(state.pid),
      module: loaded.module,
      args: shellArguments(options, promptHost),
      env,
      filesystem,
      runtimeProcess: transport,
      terminal: terminal.buffer,
      terminalAdmission: admission,
      memoryUsage: memory,
      prompt: promptHost?.buffer,
    };
    worker.postMessage(request, [filesystem.port]);
    markStartup(options.onStartupStage, "shell-worker-start-requested");
    await pending(() => started);
    markStartup(options.onStartupStage, "shell-worker-start-resolved");
    return {
      pid: state.pid,
      wasmBytes: loaded.size,
      done,
      signal: sendSignal,
      async dispose() {
        if (!runtime.disposed) {
          // A facade owns only its descendants. The shared runtime and other shell
          // roots keep running. Include synchronous reservations not admitted yet.
          const kills = killOwnedJobs();
          finish({ code: 137 }, false, 9);
          await Promise.all(kills);
          await clean();
        }
        await waitForShellWorkers(runtime, transport);
      },
    };
  } catch (error) {
    // No worker received a constructor-failed fork, so reap it without an unneeded
    // worker acknowledgement. A posted worker failure still goes through rootExit.
    if (!worker && !runtime.disposed) acknowledged = true;
    const cancelled = options.signal?.aborted;
    const kills = cancelled && accepted && !runtime.disposed ? killOwnedJobs() : [];
    finish(
      {
        code: cancelled ? 137 : 126,
        error: error instanceof Error ? error.message : String(error),
      },
      !worker,
      cancelled ? 9 : undefined,
    );
    await Promise.all(kills);
    if (!runtime.disposed) await clean();
    if (cancelled) await waitForShellWorkers(runtime, transport);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
