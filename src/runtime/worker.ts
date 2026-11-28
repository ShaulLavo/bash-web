// Own-shell guest policy, adapted from brush-web src/runtime/worker.ts at a2a4e96.
// The former bootstrap derived from bun-wasm web/src/worker.ts at
// 8d3d416aa9cb23718ed3487a33d0b06e8e373672; process/FS/descriptor services now
// remain entirely in Waffle's published browser bootstrap.
import {
  bootstrap,
  preview1Executor,
  type WorkerExecutor,
  type RuntimeWorkerRequest,
  type RuntimeWorkerMessage,
} from "@waffle-os/runtime/browser/worker";
import { SharedBridge, control } from "../bridge";
import { createExecutableQuery } from "./executable-query";
import { shellTerminalImports } from "./guest-imports";
import { promptGuest } from "./prompt-channel";
import { createShellTerminals } from "./terminal-endpoints";
import { createTerminalAdmission, type TerminalAdmission } from "./terminal-admission";
import type { ShellWorkerData } from "./worker-launcher";

export interface ShellWorkerRequest extends RuntimeWorkerRequest {
  /** Only an interactive root owns page phase, not a child sharing its terminal. */
  terminal?: SharedArrayBuffer;
  terminalAdmission?: TerminalAdmission;
  memoryUsage?: SharedArrayBuffer;
  shellOutput?: SharedArrayBuffer;
  /** Only a shell created with a prompt provider has this channel. */
  prompt?: SharedArrayBuffer;
}
export type ShellWorkerMessage =
  | RuntimeWorkerMessage
  | { type: "interrupt-delegated"; generation: bigint };
export function shellExecutor(request: ShellWorkerRequest): WorkerExecutor<ShellWorkerRequest> {
  try {
    return createShellExecutor(request);
  } catch (error) {
    // Terminal acquisition can lose to collection before bootstrap captures its observer.
    // Let bootstrap select the canonical outcome and own filesystem cleanup first.
    return {
      setup() {
        throw error;
      },
      run: preview1Executor.run,
    };
  }
}

function createShellExecutor(request: ShellWorkerRequest): WorkerExecutor<ShellWorkerRequest> {
  const data = request.runtimeProcess?.data as ShellWorkerData | undefined;
  const terminal = request.terminal ?? request.shellOutput ?? data?.shellTerminal;
  const admission =
    request.terminalAdmission ?? data?.terminalAdmission ?? createTerminalAdmission();
  const executableQuery = createExecutableQuery();
  let checkActive = () => {};
  let memory: WebAssembly.Memory | undefined;
  const bridge = request.terminal ? new SharedBridge(request.terminal) : undefined;
  const sample = request.memoryUsage ? new BigInt64Array(request.memoryUsage) : undefined;
  let lastSampledBytes = -1;
  const sampleMemory = () => {
    if (!memory || (!sample && !bridge)) return;
    const bytes = memory.buffer.byteLength;
    if (bytes === lastSampledBytes) return;
    lastSampledBytes = bytes;
    if (sample) Atomics.store(sample, 0, BigInt(bytes));
    if (bridge) Atomics.store(bridge.state, control.memory, bytes);
  };
  const terminals = createShellTerminals(request, terminal, admission, bridge, () => checkActive());
  if (request.terminal && !terminals)
    throw new TypeError("Shell root requires terminal input metadata");
  const endpoint = (target: 0 | 1 | 2) => terminals?.resolve(target);
  const prompt = promptGuest(
    request.prompt,
    () => memory,
    () => (bridge ? Atomics.load(bridge.state, control.outputWrite) : 0),
  );
  return {
    stdio:
      request.terminal && terminals
        ? { 0: terminals.resolve(0), 1: terminals.resolve(1), 2: terminals.resolve(2) }
        : undefined,
    setup(context) {
      checkActive = context.checkActive;
    },
    namespaces() {
      const shell = shellTerminalImports(
        request.terminal,
        request.terminal
          ? [0, 1, 2]
          : request.runtimeProcess?.bindings
              .filter((binding) => binding.preopen === undefined)
              .map((binding) => binding.fd),
      );
      return {
        bash_web_executable: executableQuery.namespace,
        shell_terminal: {
          inherited_fd(index: number) {
            checkActive();
            return shell.inherited_fd(index);
          },
          columns() {
            checkActive();
            return terminals?.columns() ?? shell.columns();
          },
          rows() {
            checkActive();
            return terminals?.rows() ?? shell.rows();
          },
          phase(phase: number, status: number) {
            checkActive();
            sampleMemory();
            if (phase === -1) {
              if (bridge && !bridge.closed())
                globalThis.postMessage({
                  type: "interrupt-delegated",
                  generation: bridge.readPrompt()?.generation ?? 0n,
                } satisfies ShellWorkerMessage);
              return 0;
            }
            if (phase === -2) return bridge?.cancelled() ? 1 : 0;
            shell.phase(phase, status);
            terminals?.phase(phase);
            prompt.phase(phase);
            // Only the root's prompt endpoint bounds reads at editor control bytes.
            return bridge && terminals ? 1 : 0;
          },
          prompt_names(pointer: number, capacity: number) {
            checkActive();
            return prompt.imports.prompt_names(pointer, capacity);
          },
          prompt(turn: number, context: number, length: number, pointer: number, capacity: number) {
            checkActive();
            return prompt.imports.prompt(turn, context, length, pointer, capacity);
          },
          prompt_update(turn: number, pointer: number, capacity: number) {
            checkActive();
            return prompt.imports.prompt_update(turn, pointer, capacity);
          },
          output_position() {
            checkActive();
            return prompt.imports.output_position();
          },
        },
      };
    },
    resolveTerminal: endpoint,
    spawnData: () => ({
      ...terminals?.metadata(),
      shellTerminal: terminal,
      terminalAdmission: createTerminalAdmission(),
    }),
    beforeBindings({ wasi }) {
      if (!request.terminal) for (const fd of [0, 1, 2]) wasi.descriptors.close(fd);
    },
    imports(imports, { wasi }) {
      if (imports.bash_web_executable) executableQuery.bind(wasi);
      const process = imports.runtime_proc;
      const poll = process?.poll;
      // The shell reactor polls between executor turns and before blocking.
      if (process && typeof poll === "function" && (sample || bridge || terminals)) {
        process.poll = (pointer: number, count: number, timeout: number, output: number) => {
          sampleMemory();
          terminals?.prepare();
          return poll(pointer, count, timeout, output);
        };
      }
    },
    instantiated({ instance }) {
      memory =
        instance.exports.memory instanceof WebAssembly.Memory ? instance.exports.memory : undefined;
      sampleMemory();
      terminals?.ready();
    },
    beforeFinish() {
      sampleMemory();
      terminals?.dispose();
    },
    run: preview1Executor.run,
  };
}
const host = globalThis as unknown as {
  onmessage: (event: MessageEvent<ShellWorkerRequest>) => Promise<void>;
};
host.onmessage = (event) => bootstrap(event.data, shellExecutor(event.data));
