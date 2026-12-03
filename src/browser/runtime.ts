import { createRuntime, VfsError, type Runtime, type StorageKind } from "@waffle-os/runtime";
import { runtimeStartupObserver, type StartupObserver } from "../runtime/startup-diagnostics";
import { DEFAULT_WORKSPACE } from "./start-fresh";

/** The storage an owned demo runtime may select: a saved IndexedDB workspace or memory. */
type BrowserStorage = Extract<StorageKind, "indexeddb" | "memory">;

/**
 * How long a page waits for a reloading page to release its workspace before failing
 * WORKSPACE_BUSY. Without it a reload can race the previous document's lock.
 */
export const RELOAD_GRACE_MS = 3000;

export type BrowserRuntimeLease = {
  runtime: Runtime;
  ready: Promise<void>;
  /**
   * The saved IndexedDB workspace this lease opened. Set it so the demo can offer Start fresh
   * when Waffle cannot read that workspace's format. Start fresh deletes IndexedDB only, so
   * leave it unset for OPFS storage and for a runtime the page must not delete.
   */
  workspace?: string;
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
    workspace: storage === "indexeddb" ? DEFAULT_WORKSPACE : undefined,
    dispose: () => runtime.dispose(),
  };
}
