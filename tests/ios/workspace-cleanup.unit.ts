import { test } from "bun:test";
import assert from "node:assert/strict";
import { databaseWorkspace } from "../helpers/workspace-database";
import { cleanupWorkspaceDatabases } from "./workspace-cleanup";

test("a diskfs database name yields its workspace and anything else is refused", () => {
  assert.equal(databaseWorkspace("waffle-diskfs-prompt-costs-run"), "prompt-costs-run");
  assert.throws(() => databaseWorkspace("prompt-costs-run"), /Not a Waffle workspace database/);
  assert.throws(() => databaseWorkspace("waffle-diskfs-"), /Not a Waffle workspace database/);
});

test("hosted cleanup refuses a ledger that names a bare workspace instead of its database", () => {
  assert.throws(
    () => cleanupWorkspaceDatabases([{ kind: "indexeddb", name: "startup-S01-run" }]),
    /Not a Waffle workspace database: startup-S01-run/,
  );
});
