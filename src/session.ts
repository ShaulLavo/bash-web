import { createShell, type RuntimeExit, type Shell, type ShellOptions } from "./shell";
import { control, SharedBridge, type ShellPrompt } from "./bridge";
import { runtimeSnapshot } from "./runtime/diagnostics";
import { TerminalNewlines } from "./shell-terminal-output";
import type { SharedFilesystemState } from "@waffle-os/runtime";
import { waitForStorage, type StorageStartup } from "./runtime/storage";
import {
  SessionOutput,
  type OutputListener,
  type OutputSubscriptionOptions,
} from "./session-output";

export type SessionState = "starting" | "ready" | "running" | "exited" | "failed";

/** Interactive createShell options, plus optional output and terminal geometry. */
export type SessionOptions = Omit<ShellOptions, "terminal" | "script"> & {
  storageStartup?: StorageStartup;
  onStorageState?: (state: SharedFilesystemState) => void;
  /** Cancels startup and the running session, never the borrowed runtime. */
  signal?: AbortSignal;
  cols?: number;
  rows?: number;
  /** Final display bytes, with bare LF translated to CRLF across output chunks. */
  onOutput?: OutputListener;
  onState?: (state: SessionState, detail?: string) => void;
  /** Bytes of recent output retained for replay. Defaults to 256 KiB. */
  outputLimitBytes?: number;
  trace?: boolean;
  /** Shell admission and the first prompt, after storage becomes ready. Default 60000. */
  startupTimeoutMs?: number;
};

export type StartBashOptions = Omit<
  SessionOptions,
  "runtime" | "prompt" | "lineEditor" | "onState" | "trace"
> & {
  /** Cancels pending startup. After startup, use the returned handle. */
  signal?: AbortSignal;
  /** Bytes of recent output retained for replay and the result. Defaults to 1 MiB. */
  outputLimitBytes?: number;
  /** Translate bare LF to CRLF. Defaults to false. */
  newlines?: boolean;
};

export interface BashRunResult {
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
  readonly error?: string;
}

export interface BashRun {
  readonly pid: number;
  /** Settles after exit, final output and process cleanup. */
  readonly done: Promise<BashRunResult>;
  readonly outputTruncated: boolean;
  subscribeOutput(listener: OutputListener, options?: OutputSubscriptionOptions): () => void;
  input(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  interrupt(): void;
  dispose(): Promise<void>;
}

export type { OutputListener, OutputSubscriptionOptions } from "./session-output";
const PASTE_LIMIT = 262144;
const INPUT_CHUNK = 65536;
const DRAFT_LIMIT = 65536;
const encoder = new TextEncoder();
const SUBMIT_START = encoder.encode("\x05\x15\x0b\x1b[200~");
const SUBMIT_END = encoder.encode("\x1b[201~\r");
type DeliverySpan = {
  startedAt: number;
  drainedAt: number;
  finishedAt: number;
  bytes: number;
  queuedBytes: number;
};
type FramePoint = { at: number; outputBytes: number };
export type SessionMetrics = {
  startupMs: number;
  outputBytes: number;
  inputBytes: number;
  inputLatenciesMs: number[];
  outputFrames: number;
  wasmBytes: number;
  memoryBytes: number;
  deliveries: DeliverySpan[];
  frames: FramePoint[];
  traceDropped: number;
};
export class BrowserSession {
  private readonly bridge: SharedBridge;
  private readonly newlines?: TerminalNewlines;
  private readonly output: SessionOutput;
  private readonly outputClosed = Promise.withResolvers<void>();
  private outcome?: Promise<RuntimeExit>;
  private receipt?: ShellPrompt;
  private pendingReady = false;
  private currentState?: SessionState;
  private submissions = Promise.resolve();
  private pendingSubmissions = 0;
  private shell?: Shell;
  private readonly admission = new AbortController();
  private readonly cancel = () => {
    const reason =
      this.script === undefined
        ? new Error("Shell startup was cancelled.")
        : this.options.signal?.reason;
    this.admission.abort(reason);
    // Pending admission owns cleanup until it hands us the admitted shell.
    if (this.shell) this.stop();
  };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private phase = -1;
  private finalStatus?: number;
  private guestExited = false;
  private disposed = false;
  private disposal?: Promise<void>;
  private failed = false;
  private failureMessage = "Shared terminal failed; the session was stopped.";
  private queued: Uint8Array[] = [];
  private queuedBytes = 0;
  private pendingDiscard = false;
  private pendingInputTime = 0;
  private renderPending = false;
  readonly metrics: SessionMetrics = {
    startupMs: 0,
    outputBytes: 0,
    inputBytes: 0,
    inputLatenciesMs: new Array<number>(),
    outputFrames: 0,
    wasmBytes: 0,
    memoryBytes: 0,
    deliveries: [],
    frames: [],
    traceDropped: 0,
  };
  private constructor(
    private readonly options: SessionOptions,
    private readonly script?: string,
    newlines = script === undefined,
  ) {
    if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
      throw new Error(
        "Shared memory requires HTTPS or localhost and COOP: same-origin / COEP: require-corp headers.",
      );
    }
    if (typeof Atomics.waitAsync !== "function")
      throw new Error("Shell sessions require Atomics.waitAsync support.");
    options.signal?.throwIfAborted();
    this.bridge = new SharedBridge();
    const defaultLimit = script === undefined ? 262144 : 1048576;
    this.output = new SessionOutput(options.outputLimitBytes ?? defaultLimit);
    if (newlines) this.newlines = new TerminalNewlines();
    if (options.onOutput) this.output.subscribe(options.onOutput, { replay: false });
  }
  static async create(options: SessionOptions): Promise<BrowserSession> {
    const session = new BrowserSession(options);
    await session.start();
    return session;
  }
  static async startBash(
    runtime: ShellOptions["runtime"],
    script: string,
    { newlines = false, ...options }: StartBashOptions = {},
  ): Promise<BashRun> {
    const session = new BrowserSession({ ...options, runtime }, script, newlines);
    const shell = await session.start();
    return session.job(shell.process.pid);
  }
  private async start(): Promise<Shell> {
    const options = this.options;
    options.signal?.addEventListener("abort", this.cancel, { once: true });
    const start = performance.now();
    try {
      this.resize(options.cols ?? 80, options.rows ?? 24);
      this.setState("starting");
      if (options.runtime.filesystem.state.status !== "ready") {
        await waitForStorage(options.runtime, this.admission.signal, {
          startup: options.storageStartup,
          onStartupStage: options.onStartupStage,
          onState: options.onStorageState,
        });
      }
      this.admission.signal.throwIfAborted();
      const shell = await this.waitForStartup();
      if (options.signal?.aborted) this.admission.signal.throwIfAborted();
      this.metrics.startupMs = performance.now() - start;
      return shell;
    } catch (error) {
      if (!this.disposed && !options.signal?.aborted)
        this.setState("failed", error instanceof Error ? error.message : String(error));
      await this.dispose();
      throw error;
    } finally {
      if (this.script !== undefined) options.signal?.removeEventListener("abort", this.cancel);
    }
  }
  private async waitForStartup(): Promise<Shell> {
    const limit = this.options.startupTimeoutMs ?? 60000;
    const timeout = setTimeout(
      () => this.admission.abort(new Error(`Shell startup exceeded ${limit / 1000} seconds.`)),
      limit,
    );
    try {
      return await this.initializeRuntimeShell();
    } finally {
      clearTimeout(timeout);
    }
  }
  private async initializeRuntimeShell(): Promise<Shell> {
    const shell = await createShell({
      ...this.options,
      script: this.script,
      terminal: this.bridge,
      signal: this.admission.signal,
    });
    this.shell = shell;
    this.admission.signal.throwIfAborted();
    this.metrics.wasmBytes = shell.process.wasmBytes;
    this.outcome = this.finish(shell);
    // Callers can choose to observe exit through state callbacks or dispose alone.
    void this.outcome.catch(() => {});
    this.pump();
    if (this.script === undefined)
      this.acceptPrompt(await shell.waitForPrompt({ signal: this.admission.signal }));
    return shell;
  }
  private async finish(shell: Shell): Promise<RuntimeExit> {
    const result = await shell.done;
    if (result.error) this.failureMessage = result.error;
    this.bridge.signal();
    await this.outputClosed.promise;
    // The pump saw the guest exit and delivered its last output. The host's result is the one
    // owner of the status: the bridge's status cell is shared with prompt receipts.
    if (this.guestExited && !this.failed && !result.error) {
      this.finalStatus = result.code;
      this.setState("exited", `exit status ${result.code}`);
    }
    await this.dispose();
    return result;
  }
  get done(): Promise<RuntimeExit> {
    if (!this.outcome) throw new Error("Shell session has not started");
    return this.outcome;
  }
  get outputTruncated(): boolean {
    return this.output.truncated;
  }
  subscribeOutput(listener: OutputListener, options?: OutputSubscriptionOptions): () => void {
    return this.output.subscribe(listener, options);
  }
  private job(pid: number): BashRun {
    const output = this.output;
    const done = this.done.then(({ code, error }) => ({
      exitCode: code,
      output: new TextDecoder().decode(output.snapshot()),
      truncated: output.truncated,
      ...(error === undefined ? {} : { error }),
    }));
    void done.catch(() => {});
    return {
      pid,
      done,
      get outputTruncated() {
        return output.truncated;
      },
      subscribeOutput: (listener, options) => this.subscribeOutput(listener, options),
      input: (data) => this.input(data),
      resize: (cols, rows) => this.resize(cols, rows),
      interrupt: () => this.interrupt(),
      dispose: () => this.dispose(),
    };
  }
  get state(): SessionState {
    return this.currentState ?? "starting";
  }
  get running(): boolean {
    return (
      !this.disposed &&
      (this.pendingSubmissions > 0 || Atomics.load(this.bridge.state, control.phase) === 2)
    );
  }
  get lastPrompt(): ShellPrompt | undefined {
    return this.receipt;
  }
  get lastExit(): number {
    return this.receipt?.status ?? 0;
  }
  /**
   * The shell's own exit status once the session reported `exited`: its code, or 128 + the
   * signal that ended it. Undefined before then, and stays undefined after a failure or when the
   * caller disposed or cancelled the session before the exit was reported.
   */
  get exitStatus(): number | undefined {
    return this.finalStatus;
  }
  /** Replace the whole draft and resolve after the next prompt and output handoff. */
  submit(command: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Shell is closed"));
    this.pendingSubmissions++;
    const submitted = this.submissions.then(() => this.submitOne(command));
    this.submissions = submitted.catch(() => {});
    return submitted.finally(() => {
      this.pendingSubmissions--;
    });
  }
  private async submitOne(command: string): Promise<void> {
    const shell = this.shell;
    if (!shell || this.disposed) throw new Error("Shell is closed");
    if (Atomics.load(this.bridge.state, control.phase) === 2)
      throw new Error("Shell is running a foreground command");
    const draft = encoder.encode(command);
    if (draft.length > DRAFT_LIMIT)
      throw new RangeError(
        "Submission exceeds the 64 KiB draft limit before newline normalization.",
      );
    if (command.includes("\x1b[201~"))
      throw new RangeError("Submission contains the reserved bracketed-paste terminator.");
    const input = new Uint8Array(SUBMIT_START.length + draft.length + SUBMIT_END.length);
    input.set(SUBMIT_START);
    input.set(draft, SUBMIT_START.length);
    input.set(SUBMIT_END, SUBMIT_START.length + draft.length);
    const ready = await shell.waitForPrompt({ signal: this.admission.signal });
    this.input(input);
    this.acceptPrompt(
      await shell.waitForPrompt({ after: ready.generation, signal: this.admission.signal }),
    );
  }
  private acceptPrompt(receipt: ShellPrompt): void {
    if (this.disposed || (this.receipt && receipt.generation < this.receipt.generation)) return;
    if (this.receipt?.generation !== receipt.generation) {
      // The guest publishes before the page pump. Hand off all queued output before settling submit.
      const output = this.bridge.drain(this.bridge.output.length);
      if (output.length) this.deliver(output);
      if (this.disposed) return;
      this.receipt = receipt;
      this.pendingReady = true;
    }
    if (!this.pendingReady || Atomics.load(this.bridge.state, control.phase) !== 1) return;
    if (this.bridge.cancelled()) return;
    this.pendingReady = false;
    this.setState("ready");
  }
  private setState(state: SessionState, detail?: string): void {
    if (state === this.currentState) return;
    this.currentState = state;
    try {
      this.options.onState?.(state, detail);
    } catch (error) {
      console.error("Shell state listener failed", error);
    }
  }
  runtimeSnapshot() {
    if (!this.shell) return undefined;
    return {
      ...runtimeSnapshot(this.options.runtime),
      terminal: {
        inputCapacity: this.bridge.input.length,
        outputCapacity: this.bridge.output.length,
        inputQueued: this.bridge.availableInput(),
        outputQueued:
          (Atomics.load(this.bridge.state, control.outputWrite) -
            Atomics.load(this.bridge.state, control.outputRead)) >>>
          0,
      },
    };
  }
  /** Queue a copied input chunk. Oversized pastes throw without accepting any of that call. */
  input(data: string | Uint8Array): void {
    if (this.disposed || this.failed) return;
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    if (bytes.length === 1 && bytes[0] === 3) return this.interrupt();
    if (bytes.length + this.queuedBytes > PASTE_LIMIT)
      throw new RangeError("Input exceeds the 256 KiB paste queue. Paste a smaller selection.");
    if (!bytes.length) return;
    this.pendingInputTime = performance.now();
    this.metrics.inputBytes += bytes.length;
    this.queued.push(bytes.slice());
    this.queuedBytes += bytes.length;
    this.flushInput();
  }
  /** Drop typed-ahead input, then deliver Ctrl+C to the shell's foreground job. */
  interrupt(): void {
    if (this.disposed || this.failed) return;
    this.queued = [];
    this.queuedBytes = 0;
    this.pendingInputTime = 0;
    this.renderPending = false;
    this.bridge.interrupt();
    this.pendingDiscard = !this.bridge.discardInput();
    if (!this.pendingDiscard) this.bridge.resumeInput();
    this.shell?.interrupt();
    this.phase = -1;
    this.schedulePump();
  }
  resize(cols: number, rows: number) {
    if (!this.disposed) this.bridge.resize(cols, rows);
  }
  crash() {
    if (this.disposed || this.failed) return;
    this.failureMessage = "Worker stopped unexpectedly. Restart the session to recover.";
    Atomics.store(this.bridge.state, control.phase, 4);
    this.bridge.signal();
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    const shell = this.shell;
    this.disposal = Promise.resolve().then(() => shell?.dispose());
    this.disposed = true;
    this.options.signal?.removeEventListener("abort", this.cancel);
    this.admission.abort(new Error("Shell session was closed."));
    this.bridge.close();
    this.output.close();
    this.outputClosed.resolve();
    this.shell = undefined;
    clearTimeout(this.timer);
    this.queued = [];
    this.queuedBytes = 0;
    this.pendingDiscard = false;
    return this.disposal;
  }
  private stop() {
    void this.dispose().catch((error) => console.error("Shell disposal failed", error));
  }
  markRendered() {
    if (this.options.trace && !this.disposed) {
      if (this.metrics.frames.length < 512)
        this.metrics.frames.push({
          at: performance.timeOrigin + performance.now(),
          outputBytes: this.metrics.outputBytes,
        });
      else this.metrics.traceDropped++;
    }
    if (!this.renderPending || !this.pendingInputTime || this.disposed) return;
    const samples = this.metrics.inputLatenciesMs;
    if (samples.length === 256) samples.shift();
    samples.push(performance.now() - this.pendingInputTime);
    this.pendingInputTime = 0;
    this.renderPending = false;
  }
  private fail(message: string) {
    if (this.disposed || this.failed) return;
    this.admission.abort(new Error(message));
    this.failed = true;
    this.bridge.close();
    clearTimeout(this.timer);
    this.setState("failed", message);
    this.stop();
  }
  private flushInput() {
    if (this.pendingDiscard) {
      if (!this.bridge.discardInput()) return;
      this.pendingDiscard = false;
      this.bridge.resumeInput();
    }
    if (this.bridge.cancelled()) return;
    while (true) {
      const bytes = this.queued[0];
      if (!bytes) break;
      const chunk = bytes.subarray(0, INPUT_CHUNK);
      const accepted = this.bridge.send(chunk);
      if (!accepted) return;
      this.queuedBytes -= accepted;
      if (accepted === bytes.length) {
        this.queued.shift();
        continue;
      }
      this.queued[0] = bytes.subarray(accepted);
      if (accepted < chunk.length) return;
    }
  }
  private pump() {
    if (this.disposed || this.failed) return;
    const startedAt = this.options.trace ? performance.timeOrigin + performance.now() : 0;
    const queuedBytes = this.options.trace
      ? (Atomics.load(this.bridge.state, control.outputWrite) -
          Atomics.load(this.bridge.state, control.outputRead)) >>>
        0
      : 0;
    const output = this.bridge.drain();
    const drainedAt = this.options.trace ? performance.timeOrigin + performance.now() : 0;
    if (output.length) this.deliver(output);
    if (this.options.trace && output.length) {
      if (this.metrics.deliveries.length < 512)
        this.metrics.deliveries.push({
          startedAt,
          drainedAt,
          finishedAt: performance.timeOrigin + performance.now(),
          bytes: output.length,
          queuedBytes,
        });
      else this.metrics.traceDropped++;
    }
    if (this.disposed || this.failed) return;
    const sequence = Atomics.load(this.bridge.state, control.wake);
    this.flushInput();
    this.metrics.memoryBytes = Atomics.load(this.bridge.state, control.memory);
    const phase = Atomics.load(this.bridge.state, control.phase);
    const outputPending =
      Atomics.load(this.bridge.state, control.outputWrite) !==
      Atomics.load(this.bridge.state, control.outputRead);
    if (phase >= 3 && outputPending) {
      this.schedulePump();
      return;
    }
    if (phase === 4) {
      this.fail(this.failureMessage);
      return;
    }
    if (phase !== this.phase && !this.bridge.cancelled()) {
      this.phase = phase;
      if (phase === 2) this.setState("running");
    }
    const receipt = this.bridge.readPrompt();
    if (receipt) this.acceptPrompt(receipt);
    if (this.disposed || this.failed) return;
    if (
      phase === 3 &&
      Atomics.load(this.bridge.state, control.outputWrite) ===
        Atomics.load(this.bridge.state, control.outputRead)
    ) {
      this.guestExited = true;
      this.stop();
      return;
    }
    if (outputPending) this.schedulePump();
    else this.waitForActivity(sequence);
  }
  private schedulePump() {
    if (this.disposed || this.failed || this.timer !== undefined) return;
    const outputPending =
      Atomics.load(this.bridge.state, control.outputWrite) !==
      Atomics.load(this.bridge.state, control.outputRead);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.pump();
      },
      outputPending ? 8 : 0,
    );
  }
  private waitForActivity(sequence: number) {
    const wait = Atomics.waitAsync(this.bridge.state, control.wake, sequence);
    if (wait.async) void wait.value.then(() => this.schedulePump());
    else this.schedulePump();
  }
  private deliver(bytes: Uint8Array) {
    this.metrics.outputBytes += bytes.length;
    this.metrics.outputFrames++;
    if (this.pendingInputTime) this.renderPending = true;
    if (this.newlines) this.newlines.write(bytes, this.output.write);
    else this.output.write(bytes);
  }
}

export const { startBash } = BrowserSession;

export async function runBash(
  runtime: ShellOptions["runtime"],
  script: string,
  options: StartBashOptions = {},
): Promise<BashRunResult> {
  const job = await startBash(runtime, script, options);
  const { signal } = options;
  const abort = () => {
    job.interrupt();
    void job.dispose().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    return await job.done;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
