import { deleteLegacyWorkspace, vfsCodes, type Removal } from "./indexeddb-workspace.ts";

/** What the page says when Start fresh deleted nothing, by reason. */
export const START_FRESH_MESSAGES: Record<Exclude<Removal, "deleted">, string> = {
  busy: "This workspace is open in another tab. Close the other tabs, then press Start fresh again.",
  // A reload would fail the same way, so the page stays put.
  missing:
    "Start fresh found no saved workspace to delete, so nothing was changed. Reload the page to try again.",
};

/** The workspace Waffle opens when the page names none. */
export const DEFAULT_WORKSPACE = "waffle-workspace";

type FilesystemState = { readonly status: string; readonly error?: unknown };
type Selection = { readonly name: string };
export type WorkspaceStorage = {
  remove(selection: Selection): Promise<Removal>;
};

/**
 * Whether startup failed because the stored workspace is in a format Waffle no longer reads
 * (UNSUPPORTED_FORMAT). Every other failure (a worker script that did not load, a busy or lost
 * workspace, full storage, running out of memory) can pass on a retry with the same workspace,
 * so it keeps the Restart path and gets no Start fresh.
 */
export function unreadableWorkspace(error: unknown, state: FilesystemState | undefined): boolean {
  return (
    vfsCodes(error).includes("UNSUPPORTED_FORMAT") ||
    vfsCodes(state?.error).includes("UNSUPPORTED_FORMAT")
  );
}

const waffle: WorkspaceStorage = { remove: deleteLegacyWorkspace };

/**
 * Deletes the named workspace's old-format IndexedDB database so the page can open a fresh one.
 * The failed runtime is disposed first, so it holds no connection when the database is deleted.
 * A database that is gone or was never a Waffle workspace is kept ("missing"). "busy" means
 * another connection holds it and the browser deletes it once that connection closes.
 */
export async function startFresh(
  dispose: (() => Promise<unknown>) | undefined,
  workspace: string,
  storage: WorkspaceStorage = waffle,
): Promise<Removal> {
  try {
    await dispose?.();
  } catch (error) {
    console.warn("Start fresh: the failed runtime did not dispose cleanly", error);
  }
  return storage.remove({ name: workspace });
}
