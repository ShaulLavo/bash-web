/**
 * Waffle stores an IndexedDB workspace in the database `waffle-diskfs-<workspace>`, and its page
 * runner's `allocateDatabase(prefix)` records that name in the cleanup ledger. Waffle exports no
 * helper for the name, so this is the one place bash-web spells it.
 */
const DISKFS_DATABASE_PREFIX = "waffle-diskfs-";

/** The workspace a diskfs database holds. Throws for a name Waffle would not have made. */
export function databaseWorkspace(database: string): string {
  if (!database.startsWith(DISKFS_DATABASE_PREFIX) || database === DISKFS_DATABASE_PREFIX)
    throw new Error(`Not a Waffle workspace database: ${database}`);
  return database.slice(DISKFS_DATABASE_PREFIX.length);
}
