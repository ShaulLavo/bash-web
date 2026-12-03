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
const LEGACY_OWNER_KEY = "waffle:owner";
const LEGACY_OWNER_VALUE = "waffle-fast-workspace";
const LEGACY_FORMAT_KEY = "format";
const LEGACY_FORMAT_PREFIX = "waffle-indexeddb-";
const DEFAULT_OPEN_TIMEOUT_MS = 5_000;

/** The part of `IDBFactory` the removal uses. */
export type WorkspaceDatabases = Pick<IDBFactory, "databases" | "open" | "deleteDatabase">;

const pendingDeletes = new WeakMap<WorkspaceDatabases, Set<string>>();

function queuedDeletesFor(databases: WorkspaceDatabases): Set<string> {
  let queued = pendingDeletes.get(databases);
  if (!queued) {
    queued = new Set<string>();
    pendingDeletes.set(databases, queued);
  }
  return queued;
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

type OpenResult =
  | { readonly state: "opened"; readonly database: IDBDatabase }
  | { readonly state: "missing" }
  | { readonly state: "busy" };

/**
 * Opens `name` at its current version for inspection, never creating or upgrading it.
 * Bounds the wait so an open queued behind another tab's blocked delete reports "busy"
 * instead of stalling recovery controls indefinitely.
 */
function openExisting(
  databases: WorkspaceDatabases,
  name: string,
  timeoutMs: number,
): Promise<OpenResult> {
  return new Promise((resolve) => {
    const request = databases.open(name);
    let settled = false;
    const finish = (result: OpenResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ state: "busy" }), timeoutMs);
    // A database that vanished since listing must not be recreated here.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      finish({ state: "opened", database: request.result });
    };
    request.onerror = () => finish({ state: "missing" });
  });
}

function hasExactLegacyStores(database: IDBDatabase): boolean {
  const names = database.objectStoreNames;
  return names.length === LEGACY_STORES.length && LEGACY_STORES.every((s) => names.contains(s));
}

async function hasLegacyOwnershipMetadata(database: IDBDatabase): Promise<boolean> {
  const transaction = database.transaction("metadata", "readonly");
  const completed = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("Transaction failed"));
  });
  const store = transaction.objectStore("metadata");
  const [owner, format] = await Promise.all([
    settle(store.get(LEGACY_OWNER_KEY)),
    settle(store.get(LEGACY_FORMAT_KEY)),
    completed,
  ]);
  if (owner === LEGACY_OWNER_VALUE) return true;
  return typeof format === "string" && format.startsWith(LEGACY_FORMAT_PREFIX);
}

type Inspection = "legacy" | "foreign" | "busy";

async function inspectLegacyWorkspace(
  databases: WorkspaceDatabases,
  name: string,
  timeoutMs: number,
): Promise<Inspection> {
  const listed = await databases.databases();
  if (!listed.some((entry) => entry.name === name)) return "foreign";
  const opened = await openExisting(databases, name, timeoutMs);
  if (opened.state !== "opened") return opened.state === "busy" ? "busy" : "foreign";
  try {
    if (!hasExactLegacyStores(opened.database)) return "foreign";
    return (await hasLegacyOwnershipMetadata(opened.database)) ? "legacy" : "foreign";
  } finally {
    opened.database.close();
  }
}

/** Resolves "busy" once another connection blocks the delete; the browser finishes it later. */
function deleteDatabase(databases: WorkspaceDatabases, name: string): Promise<Removal> {
  const queued = queuedDeletesFor(databases);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (outcome: Removal) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const request = databases.deleteDatabase(name);
    request.onblocked = () => {
      queued.add(name);
      finish("busy");
    };
    request.onsuccess = () => {
      queued.delete(name);
      finish("deleted");
    };
    request.onerror = () => {
      queued.delete(name);
      if (settled) return;
      settled = true;
      reject(request.error);
    };
  });
}

/**
 * Deletes the workspace Waffle saved before diskfs. Waffle refuses to open it with
 * `UNSUPPORTED_FORMAT` and neither reads nor migrates it; the old database is named after the
 * workspace. A database without both the exact old stores and Waffle ownership metadata is never
 * touched ("missing"). "busy" means another connection, such as a tab still running the old page,
 * holds it open.
 */
export async function deleteLegacyWorkspace(
  selection: { readonly name: string },
  databases: WorkspaceDatabases = indexedDB,
  options: { readonly openTimeoutMs?: number } = {},
): Promise<Removal> {
  if (queuedDeletesFor(databases).has(selection.name)) return "busy";
  const inspected = await inspectLegacyWorkspace(
    databases,
    selection.name,
    options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
  );
  if (inspected === "foreign") return "missing";
  if (inspected === "busy") return "busy";
  return deleteDatabase(databases, selection.name);
}
