import { readFile } from "node:fs/promises";
import type { Runtime } from "@waffle-os/runtime";
import { familyWasmPath } from "./build/family-assets.ts";
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "@waffle-os/runtime/adapter/worker";
import type { ProgramPackage } from "@waffle-os/runtime/programs";
import { installNodeWorkers, stopNodeWorkers } from "./build/node-worker-host.ts";
import type * as Api from "./build/waffle-node-api.ts";
import type { compileShellModule } from "../src/runtime/shell-memory.ts";

export interface WaffleCaseOptions {
  readonly modulePath: string;
  readonly tmp: string;
  readonly env: Readonly<Record<string, string>>;
  /** Directory holding the frozen oracle's argv.py/printenv.py fixture guests. */
  readonly fixtureDirectory: string;
  /** Optional archived utility directory; published package assets are used by default. */
  readonly utilityDirectory?: string;
  /** Explicit core-only selection; does not change where published assets come from. */
  readonly installPrograms?: boolean;
  /** Explicit caller program set; undefined retains every published base program. */
  readonly programs?: readonly string[];
}
export interface WaffleCaseResult {
  stdout: Buffer;
  stderr: Buffer;
  status?: number;
  crash?: string;
  outputLimit?: boolean;
}

const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const nodeDirectory = new URL("../.build/node/", import.meta.url);
const fixtures = [
  ["argv.py", "argv-py.wasm"],
  ["printenv.py", "printenv-py.wasm"],
] as const;

class OutputLimit extends Error {}

function traceCase(code: string, phase: string) {
  if (process.env.BASH_WEB_WAFFLE_TRACE !== "1") return;
  process.stderr.write(JSON.stringify({ kind: "waffle-case", phase, code }) + "\n");
}

let api: Promise<typeof Api> | undefined;
function loadApi(): Promise<typeof Api> {
  api ??= import(new URL("api.mjs", nodeDirectory).href) as Promise<typeof Api>;
  return api;
}
type RootModule = Awaited<ReturnType<typeof compileShellModule>>;
type RootApi = Pick<
  typeof import("@waffle-os/runtime/adapter/host"),
  "createWorkerProcessTransport" | "workerProcessState" | "workerProcessSlots"
> &
  Pick<typeof import("@waffle-os/runtime/adapter/host"), "claimOutcome" | "readOutcome"> &
  Pick<typeof import("@waffle-os/runtime/adapter/host"), "waitStatus"> &
  Pick<typeof import("../src/runtime/native-stop.ts"), "captureShellWorkerStop">;
const modules = new Map<string, Promise<RootModule>>();
function compiled(path: string): Promise<RootModule> {
  let module = modules.get(path);
  if (!module)
    modules.set(
      path,
      (module = Promise.all([readFile(path), loadApi()]).then(([bytes, api]) =>
        api.compileShellModule(Uint8Array.from(bytes).buffer),
      )),
    );
  return module;
}

export function selectBasePackages(
  packages: readonly ProgramPackage[],
  names?: readonly string[],
): ProgramPackage[] {
  if (!names) return packages.slice();
  const selected = new Set(names);
  return packages.map((family) => ({
    ...family,
    programs: family.programs.filter((program) =>
      selected.has(program.path.slice(program.path.lastIndexOf("/") + 1)),
    ),
  }));
}

function localBasePackages(
  directory: string | undefined,
  waffle: typeof Api,
  names?: readonly string[],
): ProgramPackage[] {
  return selectBasePackages(waffle.basePackages, names).map((family) => ({
    ...family,
    programs: family.programs.map((program) => {
      const name = program.path.slice(program.path.lastIndexOf("/") + 1);
      const path = directory ? `${directory}/${name}.wasm` : familyWasmPath(name);
      return {
        path: program.path,
        aliases: program.aliases,
        source: async () => new Uint8Array(await readFile(path)),
      };
    }),
  }));
}

async function provision(runtime: Runtime, options: WaffleCaseOptions, waffle: typeof Api) {
  // Match the standalone baseline's tree: the working directory and the system
  // helper directories, plus /bin for installed programs. Its in-memory filesystem
  // created files without a parent, so `>/dev/null` made a plain file; an empty
  // /dev directory reproduces exactly that on Waffle's real filesystem.
  for (const path of [options.tmp, "/usr/local/bin", "/usr/bin", "/bin", "/dev"])
    await runtime.filesystem.mkdirp(path);
  const adapter = "bash-web-compat:fixture";
  const workerUrl = new URL("child.mjs", nodeDirectory).href;
  runtime.registerAdapter(adapter, (context, service) => {
    const { argv, cwd, env } = context.request;
    const request = { module: context.module, args: argv, env: { ...env, PWD: cwd } };
    return waffle.launchTerminalWorker<RuntimeWorkerRequest>(runtime, service, context, {
      worker: workerUrl,
      request: { ...request, interruptible: context.interruptible },
    });
  });
  for (const [name, file] of fixtures) {
    const path = `/usr/bin/${name}`;
    await runtime.filesystem.writeFile(path, new Uint8Array());
    await runtime.filesystem.drain();
    runtime.registerProgram(path, {
      adapter,
      module: async () => (await compiled(`${options.fixtureDirectory}/${file}`)).module,
      cooperative: true,
    });
  }
  if (options.installPrograms === false) return;
  const packages = localBasePackages(options.utilityDirectory, waffle, options.programs);
  const launcher = waffle.genericProgramLauncher(new URL("preview1.mjs", nodeDirectory));
  await waffle.installPrograms(runtime, packages, { launcher });
}

export async function createWaffleRunner(options: WaffleCaseOptions) {
  installNodeWorkers();
  const waffle = await loadApi();
  const shell = await compiled(options.modulePath);
  return async (code: string): Promise<WaffleCaseResult> => {
    traceCase(code, "create");
    const runtime = waffle.createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: new URL("fs.mjs", nodeDirectory) },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let written = 0;
    let limited = false;
    let stopRoot = () => {};
    const append = (fd: number, bytes: Uint8Array) => {
      if (limited) return;
      if (written + bytes.length > OUTPUT_LIMIT_BYTES) {
        limited = true;
        stopRoot();
        return;
      }
      written += bytes.length;
      (fd === 2 ? stderr : stdout).push(Buffer.from(bytes));
    };
    try {
      traceCase(code, "provision");
      await provision(runtime, options, waffle);
      traceCase(code, "drain");
      await runtime.filesystem.drain();
      traceCase(code, "run");
      const status = await runRoot(runtime, waffle, shell, options, code, append, (stop) => {
        stopRoot = stop;
      });
      if (limited) throw new OutputLimit("compatibility output limit exceeded");
      return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), status };
    } catch (error) {
      return {
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        crash: String((error as Error)?.message ?? error),
        ...(error instanceof OutputLimit || limited ? { outputLimit: true } : {}),
      };
    } finally {
      traceCase(code, "dispose");
      await runtime.dispose();
      traceCase(code, "stop-workers");
      await stopNodeWorkers();
      traceCase(code, "complete");
    }
  };
}

export async function runRoot(
  runtime: Runtime,
  waffle: RootApi,
  guest: RootModule,
  options: WaffleCaseOptions,
  code: string,
  output: (fd: number, bytes: Uint8Array) => void,
  onStop: (stop: () => void) => void,
  // Keep the frozen Bash oracle's invocation name unless a startup test supplies argv.
  args: string[] = ["bash", "-c", code],
): Promise<number> {
  const filesystem = runtime.filesystem.fork();
  const { port: _port, ...identity } = filesystem;
  const transport = waffle.createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  transport.data = { filesystem: identity };
  const service = await runtime.processes();
  let acknowledged = false;
  let worker: Worker | undefined;
  let stopping: Promise<void> | undefined;
  const stopWorker = waffle.captureShellWorkerStop(transport);
  const stop = () =>
    (stopping ??= Promise.resolve(stopWorker(worker)).then(() => {
      if (!runtime.disposed) service.rootStopped(transport.pid);
    }));
  onStop(() => void service.kill(transport.pid, 9).catch(stop));
  const controller = {
    memory: guest.memory,
    filesystem: identity,
    output,
    acknowledged: () => acknowledged,
    canConfirmExit: () => acknowledged,
    stop,
  };
  await service.adoptRuntimeRoot(transport, controller);
  const supervisor = await service.ready();
  const state = waffle.workerProcessState(transport);
  const root = new Worker(new URL("root.mjs", nodeDirectory), { type: "module" });
  worker = root;
  const status = await new Promise<number>((resolve, reject) => {
    const settle = (outcome: { kind: "exited" | "signaled"; code: number }, ack: boolean) => {
      unobserve();
      acknowledged ||= ack;
      const status = waffle.waitStatus(waffle.claimOutcome(state.signals.outcome, outcome));
      service.rootExit(transport.pid, status).then(() => resolve(status), reject);
    };
    const unobserve = supervisor.onChildExit((event) => {
      if (event.pid === transport.pid) {
        unobserve();
        resolve(waffle.waitStatus(event.result));
      }
    });
    root.onerror = (event) => {
      event.preventDefault();
      reject(new Error(`root worker failed: ${event.message}`));
    };
    root.onmessageerror = () => reject(new Error("root worker message decode failed"));
    root.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
      if (runtime.disposed) return;
      if (data.type === "shared-control-allocation") {
        service.rootControlAllocated(transport.pid, data.buffer);
      } else if (data.type === "runtime-proc") {
        if (waffle.readOutcome(state.signals.outcome)?.kind === "signaled")
          service.rejectRuntimeMessage(data, transport.pid);
        else void service.runtimeMessage(data, transport.pid).catch(reject);
      } else if (data.type === "stdout" || data.type === "stderr") {
        output(data.type === "stderr" ? 2 : 1, data.data);
      } else if (data.type === "exit") {
        settle({ kind: "exited", code: data.code }, true);
      } else if (data.type === "default-signal") {
        settle({ kind: "signaled", code: data.signal }, false);
      } else if (data.type === "error" || data.type === "cleanup-error") {
        acknowledged ||= data.type === "error";
        reject(new Error(data.message));
      }
    };
    const request: RuntimeWorkerRequest = {
      module: guest.module,
      controlGrant: service.rootControlGrant(transport.pid),
      args,
      // The baseline's standalone CLI entry defaulted PATH to /usr/bin:/bin; the
      // runtime entry inherits only its environment, so the instrument supplies it.
      env: { PATH: "/usr/bin:/bin", ...options.env, PWD: options.tmp },
      filesystem,
      runtimeProcess: transport,
    };
    root.postMessage(request, [filesystem.port]);
  });
  // The oracle reads its pipes until every writer closes, so background jobs that
  // outlive the root still write. Join them; the pool's case timeout bounds this.
  const live = () =>
    waffle
      .workerProcessSlots(transport)
      .some(
        (slot) => !waffle.readOutcome(waffle.workerProcessState(transport, slot).signals.outcome),
      );
  while (live() && !runtime.disposed) await new Promise((resolve) => setTimeout(resolve, 2));
  await stop();
  return status;
}
