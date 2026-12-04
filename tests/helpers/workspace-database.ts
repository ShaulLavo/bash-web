/**
 * Waffle stores an IndexedDB workspace in the database `waffle-diskfs-<workspace>`
 * (`openIndexedDbDisk` in Waffle's `vfs/worker/kernel-worker.ts`, and its page runner's
 * `storage-policy.ts`). Waffle exports no helper for the name, so this is the one place
 * bash-web spells it.
 */
const DISKFS_DATABASE_PREFIX = "waffle-diskfs-";

/** The IndexedDB database Waffle keeps `workspace` in. */
export function workspaceDatabase(workspace: string): string {
  return `${DISKFS_DATABASE_PREFIX}${workspace}`;
}

/** The workspace a diskfs database holds. Throws for a name Waffle would not have made. */
export function databaseWorkspace(database: string): string {
  if (!database.startsWith(DISKFS_DATABASE_PREFIX) || database === DISKFS_DATABASE_PREFIX)
    throw new Error(`Not a Waffle workspace database: ${database}`);
  return database.slice(DISKFS_DATABASE_PREFIX.length);
}
