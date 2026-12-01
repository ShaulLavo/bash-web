// Acceptance/demo composition. Everyday programs come from Waffle's base package.
import { installBase } from "@waffle-os/base";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { type SharedFilesystemOptions } from "@waffle-os/runtime/adapter/host";
import { withVfsImplementation } from "@waffle-os/runtime/testing/vfs-selector";
import { mountBrowser, type BrowserRuntimeLease } from "../src/browser/main";
import { DEFAULT_WORKSPACE } from "../src/browser/start-fresh";
import { genericProgramLauncher } from "../src/runtime/program-launcher";
import { installShellCommands } from "../src/shell-commands";
import { registerTestPrograms } from "./helpers/test-programs";
import filesystemWorkerUrl from "../.build/browser/fs-worker.js?url";
import programWorkerUrl from "../node_modules/@waffle-os/runtime/workers/preview1.ts?worker&url";

declare global {
  interface Window {
    readSortUniqOutput?: () => Promise<{ stdout: number[]; stderrPresent: boolean }>;
    rgTest?: {
      readFile(path: string): Promise<string | undefined>;
      writeFile(path: string, text: string): Promise<void>;
    };
  }
}

async function readSortUniqOutput(runtime: Runtime) {
  const stdout = await runtime.filesystem.readFile("/tmp/sort-uniq-output");
  const stderr = await runtime.filesystem.readFile("/tmp/sort-uniq-error");
  if (!stdout || !stderr) throw new Error("Missing sort/uniq observation output files");
  return { stdout: Array.from(stdout), stderrPresent: stderr.length > 0 };
}

async function prepareRg(runtime: ReturnType<typeof createRuntime>): Promise<void> {
  const { rgFiles } =
    await import("../node_modules/@waffle-os/ripgrep/tests/helpers/rg-fixtures.ts");
  const directory = "/home/guest/rg-fixture";
  const encoder = new TextEncoder();
  for (const [name, text] of Object.entries(rgFiles)) {
    const path = `${directory}/${name}`;
    await runtime.filesystem.mkdirp(path.slice(0, path.lastIndexOf("/")));
    await runtime.filesystem.writeFile(path, encoder.encode(text));
  }
  await runtime.filesystem.drain();
  window.rgTest = {
    async readFile(path) {
      const bytes = await runtime.filesystem.readFile(path);
      return bytes && new TextDecoder().decode(bytes);
    },
    async writeFile(path, text) {
      await runtime.filesystem.writeFile(path, encoder.encode(text));
      await runtime.filesystem.drain();
    },
  };
}

function filesystemOptions(): Omit<SharedFilesystemOptions, "worker" | "mode"> & {
  readonly mode?: "fast" | "memory";
} {
  const query = new URLSearchParams(location.search);
  const defaults = {
    mode: "fast",
  } as const;
  if (query.get("test") !== "1") return defaults;
  const name = query.get("workspace") ?? undefined;
  if (query.get("storage") === "safe") return { ...defaults, name, mode: "safe" as never };
  const whenBusy = query.get("whenBusy");
  if (query.get("storage") === "opfs") {
    if (whenBusy === "takeover") throw new TypeError('OPFS storage only supports whenBusy: "wait"');
    return withVfsImplementation("opfs-memory", { ...defaults, name, mode: "fast" });
  }
  return {
    ...defaults,
    name,
    whenBusy: whenBusy === "wait" ? "wait" : undefined,
  };
}

mountBrowser({
  acquireRuntime(onStartupStage): BrowserRuntimeLease {
    const filesystem = filesystemOptions();
    const runtime = createRuntime({
      filesystem,
      workers: { fs: filesystemWorkerUrl },
      onStartupStage,
    });
    const query = new URLSearchParams(location.search);
    if (query.get("test") === "1") window.readSortUniqOutput = () => readSortUniqOutput(runtime);
    if (
      query.get("test") === "1" &&
      query.get("storage") === "opfs" &&
      runtime.filesystem.vfs.implementation !== "opfs-memory"
    )
      throw new Error("OPFS conformance selector did not reach the runtime");
    const registration = new AbortController();
    // Base registers every everyday family lazily on the caller's one runtime.
    const ready = Promise.all([
      registerTestPrograms(runtime, registration.signal, onStartupStage),
      query.get("exec") === "source"
        ? import("./helpers/exec-source-shell").then(({ registerExecSourceShell }) =>
            registerExecSourceShell(runtime),
          )
        : undefined,
      query.get("test") === "1" && query.get("rg") === "1" ? prepareRg(runtime) : undefined,
      installShellCommands(runtime),
      installBase(runtime, { launcher: genericProgramLauncher(programWorkerUrl) }),
    ]).then(() => {});
    let disposing: Promise<void> | undefined;
    return {
      runtime,
      ready,
      // Start fresh checks and deletes IndexedDB only, so it is offered only when the runtime
      // really uses IndexedDB (the URL's storage selector is ignored outside test mode).
      workspace:
        filesystem.mode === "fast" && runtime.filesystem.vfs.implementation === "indexeddb"
          ? (filesystem.name ?? DEFAULT_WORKSPACE)
          : undefined,
      dispose() {
        registration.abort(new Error("Test program registration was cancelled."));
        // The owner fences admitted filesystem work itself. Do not wait for a fetch
        // or compilation to settle before starting that teardown.
        return (disposing ??= runtime.dispose());
      },
    };
  },
});
