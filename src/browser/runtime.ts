import { createRuntime, VfsError, type Runtime, type StorageKind } from "@waffle-os/runtime";
import { runtimeStartupObserver, type StartupObserver } from "../runtime/startup-diagnostics";

/** The storage an owned demo runtime may select: a saved IndexedDB workspace or memory. */
type BrowserStorage = Extract<StorageKind, "indexeddb" | "memory">;

/**
 * How long a page waits for a reloading page to release its workspace before failing
 * WORKSPACE_BUSY. Without it a reload can race the previous document's lock.
 */
export const RELOAD_GRACE_MS = 3000;

/**
 * The saved workspace the demo opens when the page names none. It is bash-web's own name, so a
 * database another app or an older Waffle left under a different name is never opened or touched.
 */
export const DEFAULT_WORKSPACE = "bash-web";

export type BrowserRuntimeLease = {
  runtime: Runtime;
  ready: Promise<void>;
  dispose(): Promise<void>;
};
export type BrowserHostOptions =
  | { runtime: Runtime; acquireRuntime?: never; storage?: never }
  | {
      runtime?: never;
      acquireRuntime: (onStartupStage?: StartupObserver) => BrowserRuntimeLease;
      storage?: never;
    }
  | { runtime?: never; acquireRuntime?: never; storage?: BrowserStorage };

type RuntimeCreation = {
  workerURL: string;
  search: string;
  onStartupStage?: StartupObserver;
};

export function acquireBrowserRuntime(
  options: BrowserHostOptions,
  creation: RuntimeCreation,
): BrowserRuntimeLease {
  if (options.runtime)
    return { runtime: options.runtime, ready: Promise.resolve(), dispose: async () => {} };
  if (options.acquireRuntime) return options.acquireRuntime(creation.onStartupStage);
  const storage =
    options.storage ?? new URLSearchParams(creation.search).get("storage") ?? "indexeddb";
  if (storage !== "indexeddb" && storage !== "memory")
    throw new VfsError(
      "INVALID_VFS_SETTINGS",
      String(storage),
      `Unsupported storage: ${String(storage)}`,
    );
  const runtime = createRuntime({
    filesystem: {
      storage,
      name: DEFAULT_WORKSPACE,
      workspaceOwnership: { reloadGraceMs: RELOAD_GRACE_MS },
    },
    workers: { fs: creation.workerURL },
    onStartupStage: runtimeStartupObserver(creation.onStartupStage),
  });
  return {
    runtime,
    ready: Promise.resolve(),
    dispose: () => runtime.dispose(),
  };
}
