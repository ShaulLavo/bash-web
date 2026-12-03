import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteLegacyWorkspace, type WorkspaceDatabases } from "./indexeddb-workspace.ts";
import { startFresh, unreadableWorkspace, type WorkspaceStorage } from "./start-fresh.ts";

const vfsError = (code: string) =>
  Object.assign(new Error(code), { name: "VfsError", code, vfs: "indexeddb" });

test("only a stored format Waffle cannot read offers Start fresh", () => {
  assert.equal(unreadableWorkspace(vfsError("UNSUPPORTED_FORMAT"), { status: "opening" }), true);
  assert.equal(
    unreadableWorkspace(
      new Error("mkdirp failed", { cause: vfsError("UNSUPPORTED_FORMAT") }),
      undefined,
    ),
    true,
  );
  assert.equal(
    unreadableWorkspace(new Error("other"), {
      status: "failed",
      error: vfsError("UNSUPPORTED_FORMAT"),
    }),
    true,
  );
});

test("failures a retry can fix keep the workspace and offer no Start fresh", () => {
  // A filesystem worker that did not load, a workspace another tab holds, a lost IndexedDB
  // connection, full storage and missing browser support all open the same workspace on a retry.
  const retryable = [
    new Error("Failed to load worker script fs-worker.js"),
    vfsError("WORKSPACE_BUSY"),
    new Error("Connection to Indexed Database server lost. Refresh the page to try again"),
    new DOMException("full", "QuotaExceededError"),
    vfsError("STORAGE_UNAVAILABLE"),
    new RangeError("Out of memory"),
  ];
  for (const error of retryable)
    assert.equal(unreadableWorkspace(error, { status: "failed", error }), false);
  assert.equal(unreadableWorkspace(new Error("engine missing"), { status: "ready" }), false);
  assert.equal(unreadableWorkspace("UNSUPPORTED_FORMAT", undefined), false);
});

function storage(answer: Awaited<ReturnType<WorkspaceStorage["remove"]>>) {
  const calls: string[] = [];
  const workspaceStorage: WorkspaceStorage = {
    async remove(selection) {
      calls.push(`remove ${selection.name}`);
      return answer;
    },
  };
  return { calls, storage: workspaceStorage };
}

test("Start fresh disposes the failed runtime before it claims the workspace", async () => {
  const { calls, storage: waffle } = storage("deleted");
  const result = await startFresh(
    async () => {
      calls.push("dispose");
    },
    "waffle-workspace",
    waffle,
  );
  assert.equal(result, "deleted");
  assert.deepEqual(calls, ["dispose", "remove waffle-workspace"]);
});

test("Start fresh passes every reason for deleting nothing through", async () => {
  for (const answer of ["missing", "busy"] as const) {
    const { calls, storage: waffle } = storage(answer);
    assert.equal(await startFresh(undefined, "waffle-workspace", waffle), answer);
    assert.deepEqual(calls, ["remove waffle-workspace"]);
  }
});

test("Start fresh surfaces a failing claim and still removes nothing it did not check", async () => {
  const failing: WorkspaceStorage = {
    async remove() {
      throw new Error("Connection to Indexed Database server lost");
    },
  };
  await assert.rejects(
    startFresh(undefined, "waffle-workspace", failing),
    /Connection to Indexed Database server lost/,
  );
});

test("Start fresh still claims the workspace when disposal fails", async (context) => {
  context.mock.method(console, "warn", () => {});
  const { calls, storage: waffle } = storage("deleted");
  const result = await startFresh(
    async () => {
      calls.push("dispose");
      throw new Error("worker gone");
    },
    "waffle-workspace",
    waffle,
  );
  assert.equal(result, "deleted");
  assert.deepEqual(calls, ["dispose", "remove waffle-workspace"]);
});

type FakeRequest = {
  result?: unknown;
  error?: DOMException | null;
  transaction?: { abort(): void } | null;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
  onblocked?: () => void;
};

interface FakeStoredDatabase {
  readonly name: string;
  readonly stores: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** An IndexedDB with one stored database, whose delete succeeds or is blocked by a connection. */
function databases(
  stored: FakeStoredDatabase | undefined,
  options: { readonly blocked?: boolean; readonly stallOpen?: boolean } = {},
) {
  const calls: string[] = [];
  let releaseDelete: (() => void) | undefined;
  let releaseStalledOpen: (() => void) | undefined;
  const request = (body: (request: FakeRequest) => void) => {
    const pending: FakeRequest = {};
    queueMicrotask(() => body(pending));
    return pending;
  };
  const factory = {
    async databases() {
      return stored ? [{ name: stored.name, version: 1 }] : [];
    },
    open(name: string) {
      calls.push(`open ${name}`);
      if (options.stallOpen) {
        const pending: FakeRequest = {};
        releaseStalledOpen = () => {
          pending.result = { close: () => calls.push(`late-close ${name}`) };
          pending.onsuccess?.();
        };
        return pending;
      }
      return request((pending) => {
        if (stored?.name !== name) {
          pending.transaction = { abort: () => calls.push(`abort ${name}`) };
          pending.onupgradeneeded?.();
          pending.error = new DOMException("Aborted", "AbortError");
          pending.onerror?.();
          return;
        }
        pending.result = {
          objectStoreNames: {
            length: stored.stores.length,
            contains: (store: string) => stored.stores.includes(store),
          },
          transaction: () => {
            const tx: { oncomplete?: () => void } = {};
            let pendingReads = 0;
            return {
              set oncomplete(fn: (() => void) | undefined) {
                tx.oncomplete = fn;
              },
              objectStore: () => ({
                get: (key: string) => {
                  pendingReads++;
                  return request((read) => {
                    read.result = stored.metadata?.[key];
                    read.onsuccess?.();
                    if (--pendingReads === 0) queueMicrotask(() => tx.oncomplete?.());
                  });
                },
              }),
            };
          },
          close: () => calls.push(`close ${name}`),
        };
        pending.onsuccess?.();
      });
    },
    deleteDatabase(name: string) {
      calls.push(`delete ${name}`);
      return request((pending) => {
        if (!options.blocked) {
          pending.onsuccess?.();
          return;
        }
        releaseDelete = () => pending.onsuccess?.();
        pending.onblocked?.();
      });
    },
  };
  return {
    calls,
    factory: factory as unknown as WorkspaceDatabases,
    finishBlockedDelete: () => releaseDelete?.(),
    finishStalledOpen: () => releaseStalledOpen?.(),
  };
}

const legacy: FakeStoredDatabase = {
  name: "waffle-workspace",
  stores: ["metadata", "journal", "data"],
  metadata: { "waffle:owner": "waffle-fast-workspace", format: "waffle-indexeddb-v0" },
};

test("Start fresh deletes the old-format workspace database", async () => {
  const { calls, factory } = databases(legacy);
  assert.equal(await deleteLegacyWorkspace({ name: "waffle-workspace" }, factory), "deleted");
  assert.deepEqual(calls, [
    "open waffle-workspace",
    "close waffle-workspace",
    "delete waffle-workspace",
  ]);
  const legacyByFormat = databases({
    name: "waffle-workspace",
    stores: ["metadata", "journal", "data"],
    metadata: { format: "waffle-indexeddb-v1" },
  });
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, legacyByFormat.factory),
    "deleted",
  );
});

test("Start fresh reports another connection holding the old database as busy and allows retries", async () => {
  const blocked = databases(legacy, { blocked: true });
  assert.equal(await deleteLegacyWorkspace({ name: "waffle-workspace" }, blocked.factory), "busy");
  // Retrying while the queued delete is still blocked returns busy immediately without re-opening.
  assert.equal(await deleteLegacyWorkspace({ name: "waffle-workspace" }, blocked.factory), "busy");
  assert.deepEqual(blocked.calls, [
    "open waffle-workspace",
    "close waffle-workspace",
    "delete waffle-workspace",
  ]);
  blocked.finishBlockedDelete();
  // A cross-tab blocked delete that stalls open() also resolves busy and closes any late handle.
  const stalled = databases(legacy, { stallOpen: true });
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, stalled.factory, {
      openTimeoutMs: 10,
    }),
    "busy",
  );
  stalled.finishStalledOpen();
  assert.deepEqual(stalled.calls, ["open waffle-workspace", "late-close waffle-workspace"]);
});

test("Start fresh never deletes a database without exact stores and Waffle ownership metadata", async () => {
  const extraStore = databases({
    name: "waffle-workspace",
    stores: ["metadata", "journal", "data", "app-settings"],
    metadata: { "waffle:owner": "waffle-fast-workspace" },
  });
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, extraStore.factory),
    "missing",
  );
  assert.deepEqual(extraStore.calls, ["open waffle-workspace", "close waffle-workspace"]);

  const unmarked = databases({
    name: "waffle-workspace",
    stores: ["metadata", "journal", "data"],
    metadata: { app: "unrelated" },
  });
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, unmarked.factory),
    "missing",
  );
  assert.deepEqual(unmarked.calls, ["open waffle-workspace", "close waffle-workspace"]);

  const foreign = databases({ name: "waffle-workspace", stores: ["metadata", "notes"] });
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, foreign.factory),
    "missing",
  );
  assert.deepEqual(foreign.calls, ["open waffle-workspace", "close waffle-workspace"]);

  const absent = databases(undefined);
  assert.equal(
    await deleteLegacyWorkspace({ name: "waffle-workspace" }, absent.factory),
    "missing",
  );
  assert.deepEqual(absent.calls, []);
});
