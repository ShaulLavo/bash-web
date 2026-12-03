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

export type Removal = "deleted" | "missing" | "busy";

/** The object stores of the IndexedDB workspace Waffle saved before diskfs. */
const LEGACY_STORES = ["metadata", "journal", "data"] as const;

/** The part of `IDBFactory` the removal uses. */
export type WorkspaceDatabases = Pick<IDBFactory, "databases" | "open" | "deleteDatabase">;

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Opens `name` at its current version for inspection, never creating or upgrading it. */
function openExisting(databases: WorkspaceDatabases, name: string): Promise<IDBDatabase | null> {
  const request = databases.open(name);
  // A database that vanished since listing must not be recreated here.
  request.onupgradeneeded = () => request.transaction?.abort();
  return settle(request).catch(() => null);
}

async function isLegacyWorkspace(databases: WorkspaceDatabases, name: string): Promise<boolean> {
  const listed = await databases.databases();
  if (!listed.some((entry) => entry.name === name)) return false;
  const database = await openExisting(databases, name);
  if (!database) return false;
  try {
    return LEGACY_STORES.every((store) => database.objectStoreNames.contains(store));
  } finally {
    database.close();
  }
}

/** Resolves "busy" once another connection blocks the delete; the browser finishes it later. */
function deleteDatabase(databases: WorkspaceDatabases, name: string): Promise<Removal> {
  return new Promise((resolve, reject) => {
    const request = databases.deleteDatabase(name);
    request.onblocked = () => resolve("busy");
    request.onsuccess = () => resolve("deleted");
    request.onerror = () => reject(request.error);
  });
}

/**
 * Deletes the workspace Waffle saved before diskfs. Waffle refuses to open it with
 * `UNSUPPORTED_FORMAT` and neither reads nor migrates it; the old database is named after the
 * workspace. A database without exactly the old stores is never touched ("missing"). "busy" means
 * another connection, such as a tab still running the old page, holds it open.
 */
export async function deleteLegacyWorkspace(
  selection: { readonly name: string },
  databases: WorkspaceDatabases = indexedDB,
): Promise<Removal> {
  if (!(await isLegacyWorkspace(databases, selection.name))) return "missing";
  return deleteDatabase(databases, selection.name);
}
