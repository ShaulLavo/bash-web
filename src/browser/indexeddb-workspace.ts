import { deleteUnreadableWorkspace as deleteWaffleUnreadableWorkspace } from "@waffle-os/runtime/workspaces";

/** The VfsError codes along an error's cause chain. Errors cross the filesystem worker as VfsError. */
export function vfsCodes(error: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ("name" in current && current.name === "VfsError" && "code" in current)
      if (typeof current.code === "string") found.push(current.code);
    current = "cause" in current ? current.cause : undefined;
  }
  return found;
}

export type Removal = "deleted" | "missing" | "busy" | "readable";

/**
 * Deletes a saved workspace from IndexedDB only, and only while it still cannot be read,
 * delegating directly to Waffle's public workspace maintenance API.
 */
export async function deleteUnreadableWorkspace(selection: {
  readonly name: string;
}): Promise<Removal> {
  const result = await deleteWaffleUnreadableWorkspace(
    { mode: "fast", name: selection.name },
    { scope: "indexeddb" },
  );
  if (typeof result !== "string") {
    void result.settled.catch(() => {});
    return "busy";
  }
  return result;
}
