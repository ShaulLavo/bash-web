import { cleanupStorage, type StorageEntry } from "@waffle-os/runtime/testing/page-runner/page";
import { databaseWorkspace } from "../helpers/workspace-database";

/**
 * Hosted page `finish` for suites whose cases open Waffle workspaces. Every IndexedDB entry must
 * name the database Waffle created for the workspace; a bare workspace name would let cleanup
 * "delete" a database that never existed and leak the real one. `cleanupStorage` then deletes
 * each entry and reports any database that still exists as remaining, which fails the run.
 */
export function cleanupWorkspaceDatabases(
  ledger: readonly StorageEntry[],
): Promise<StorageEntry[]> {
  for (const entry of ledger) if (entry.kind === "indexeddb") databaseWorkspace(entry.name);
  return cleanupStorage(ledger);
}
