import { randomUUID } from "node:crypto";
import { navigateTestPage } from "./helpers/navigate-test-page.ts";
import { expect, test, type Page } from "@playwright/test";
import { STORAGE_READY_TIMEOUT_MS } from "../src/runtime/storage.ts";
import { startupReady } from "./helpers/readiness.ts";
import { opfsTest } from "./helpers/opfs-test.ts";
import { OUTCOME_HANG_MS } from "./helpers/outcome-timeouts.ts";

/** Waffle reports a workspace another tab owns as still opening, never as a shell failure. */
async function opening(page: Page) {
  await expect.poll(() => page.evaluate(() => window.bashWeb?.snapshot().state)).toBe("starting");
  expect(await page.evaluate(() => window.bashWeb?.snapshot().storage?.status)).toBe("opening");
  expect(await page.evaluate(() => window.bashWeb?.snapshot().error)).toBeUndefined();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("Starting shell…")).toBeVisible();
}

for (const storage of ["opfs", "indexeddb"]) {
  const storageTest = storage === "opfs" ? opfsTest : test;
  storageTest(
    `${storage} onBusy wait outlasts the shell timeout, then opens when its owning tab closes`,
    async ({ context, page }) => {
      const query = new URLSearchParams({
        test: "1",
        renderer: "canvas",
        storage,
        onBusy: "wait",
        workspace: `bash-web-storage-${randomUUID()}`,
      });
      await navigateTestPage(page, `/?${query}`);
      await startupReady(page);
      const second = await context.newPage();
      try {
        query.set("startupTimeout", "3000");
        await navigateTestPage(second, `/?${query}`);
        await opening(second);
        await second.waitForTimeout(3300);
        await opening(second);
        await page.close();
        await startupReady(second);
        await expectOutput(second, "printf 'storage-resumed\\n'", "storage-resumed");
      } finally {
        await second.close();
      }
    },
  );
}

test("a workspace another tab owns fails WORKSPACE_BUSY, offers no Start fresh, and Restart opens it", async ({
  context,
  page,
}) => {
  const query = new URLSearchParams({
    test: "1",
    renderer: "canvas",
    workspace: `bash-web-storage-busy-${randomUUID()}`,
  });
  await navigateTestPage(page, `/?${query}`);
  await startupReady(page);
  const second = await context.newPage();
  try {
    await navigateTestPage(second, `/?${query}`);
    await expect(second.getByRole("alert")).toContainText("WORKSPACE_BUSY");
    expect(await second.evaluate(() => window.bashWeb?.snapshot().state)).toBe("failed");
    // Another tab owning the workspace is fixed by a retry, not by deleting the workspace.
    await expect(second.getByRole("button", { name: "Start fresh" })).toHaveCount(0);
    await page.close();
    const restarted = second.evaluate(() => window.bashWeb?.restart());
    await startupReady(second);
    await restarted;
    await expectOutput(second, "printf 'busy-restarted\\n'", "busy-restarted");
  } finally {
    await second.close();
  }
});

test("awaited disposal cancels a queued workspace wait before a replacement runtime is acquired", async ({
  context,
  page,
}) => {
  const query = new URLSearchParams({
    test: "1",
    renderer: "canvas",
    onBusy: "wait",
    workspace: `bash-web-storage-dispose-${randomUUID()}`,
  });
  await navigateTestPage(page, `/?${query}`);
  await startupReady(page);
  const second = await context.newPage();
  try {
    await navigateTestPage(second, `/?${query}`);
    await opening(second);
    // This must finish while the other tab still owns the lock, without leaving a queued request.
    await second.evaluate(() => window.bashWeb?.dispose());
    expect(await second.evaluate(() => window.bashWeb?.metrics())).toBeUndefined();
    const restarted = second.evaluate(() => window.bashWeb?.restart());
    await opening(second);
    await page.close();
    await startupReady(second);
    await restarted;
  } finally {
    await second.close();
  }
});

// Serialized into only the first filesystem worker response. Keep the native open/schema
// work, but withhold its success event so storage startup cannot finish.
function holdIndexedDBOpen() {
  // WebKit can collect the indexedDB wrapper and its own-property hook.
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, version) {
    const request = open.call(this, name, version);
    request.addEventListener(
      "success",
      (event) => {
        event.stopImmediatePropagation();
        console.info("bash-web:test:indexeddb-open-held");
      },
      { once: true },
    );
    return request;
  };
}

async function injectFsWorkerOnce(page: Page, patch: () => void) {
  let injected = false;
  // Avoid `{ times: 1 }`: Playwright 1.64.1 drops the handler from `page._routes`
  // before `route.fetch()` settles, so `navigateTestPage`'s `page.unroute` on WebKit
  // can tear down interception mid-flight and reject `route.fulfill` as already handled.
  await page.route("**/fs-worker*.js", async (route) => {
    if (injected) {
      await route.fallback();
      return;
    }
    injected = true;
    const response = await route.fetch({ timeout: OUTCOME_HANG_MS });
    await route.fulfill({
      response,
      body: `(${patch.toString()})();\n${await response.text()}`,
    });
  });
}

test("an IndexedDB storage opening timeout allows Restart to complete", async ({ page }) => {
  let heldOpens = 0;
  page.on("console", (message) => {
    if (message.text() === "bash-web:test:indexeddb-open-held") heldOpens++;
  });
  await injectFsWorkerOnce(page, holdIndexedDBOpen);
  await page.clock.install();
  const query = new URLSearchParams({
    test: "1",
    renderer: "canvas",
    storage: "indexeddb",
    workspace: `bash-web-storage-opening-${randomUUID()}`,
  });
  await navigateTestPage(page, `/?${query}`);
  await expect.poll(() => heldOpens).toBe(1);
  expect(await page.evaluate(() => window.bashWeb?.snapshot().storage?.status)).toBe("opening");
  expect(await page.evaluate(() => window.bashWeb?.metrics())).toBeUndefined();
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Exercise the real production guard; neither application timeout is shortened.
  await page.clock.fastForward(STORAGE_READY_TIMEOUT_MS + 1);
  await expect.poll(() => page.evaluate(() => window.bashWeb?.snapshot().state)).toBe("failed");
  await expect(page.getByRole("alert")).toContainText(
    "Browser storage did not become ready within 60 seconds.",
  );

  // The one-shot fault is gone. Restart must join the old owner's disposal,
  // acquire a new runtime on this same page and admit a real shell.
  const restarted = page.evaluate(() => window.bashWeb?.restart());
  await startupReady(page);
  await restarted;
  expect(heldOpens).toBe(1);
  expect(await page.evaluate(() => window.bashWeb?.snapshot().error)).toBeUndefined();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expectOutput(page, "printf 'storage-restarted\\n'", "storage-restarted");
});

async function seedOrigin(page: Page) {
  await page.route("**/storage-seed", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Storage fixture</title>",
    }),
  );
  await navigateTestPage(page, "/storage-seed");
}

/** A workspace saved by the filesystem Waffle used before diskfs, which it no longer reads. */
async function oldFormatWorkspace(page: Page, name: string) {
  await seedOrigin(page);
  await page.evaluate(
    (workspace) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(workspace, 1);
        request.onupgradeneeded = () => {
          for (const store of ["metadata", "journal", "data"])
            request.result.createObjectStore(store);
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("metadata", "readwrite");
          const metadata = transaction.objectStore("metadata");
          metadata.put("waffle-fast-workspace", "waffle:owner");
          metadata.put("waffle-indexeddb-v0", "format");
          transaction.oncomplete = () => {
            database.close();
            resolve();
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        };
      }),
    name,
  );
}

/** A database that is not a Waffle workspace, named like one, holding the owner's data. */
async function foreignDatabase(
  page: Page,
  name: string,
  action: "seed" | "read" = "read",
  storeNames: readonly string[] = ["foreign"],
  targetStore = storeNames[0]!,
) {
  return page.evaluate(
    async ({ workspace, action, storeNames, targetStore }) => {
      const request = indexedDB.open(workspace, 1);
      request.onupgradeneeded = () => {
        if (action === "seed") {
          for (const store of storeNames) request.result.createObjectStore(store);
        } else {
          request.transaction?.abort();
        }
      };
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const stores = Array.from(db.objectStoreNames).sort();
        const transaction = db.transaction(
          targetStore,
          action === "seed" ? "readwrite" : "readonly",
        );
        const completed = new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
        });
        const store = transaction.objectStore(targetStore);
        if (action === "seed") store.put("owner-data", "sentinel");
        const read = store.get("sentinel");
        const value = await new Promise<unknown>((resolve, reject) => {
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        await completed;
        return { stores, value };
      } finally {
        db.close();
      }
    },
    { workspace: name, action, storeNames, targetStore },
  );
}

/** Seeds an old-format workspace and opens the demo on it, which fails to start. */
async function failedStartup(page: Page, label: string) {
  const name = `bash-web-start-fresh-${label}-${randomUUID()}`;
  await oldFormatWorkspace(page, name);
  const query = new URLSearchParams({ test: "1", renderer: "canvas", workspace: name });
  await navigateTestPage(page, `/?${query}`);
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  return { name, query };
}

async function confirmStartFresh(page: Page) {
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Start fresh" }).click();
}

/** Confirms Start fresh and waits for the page it reloads into. */
async function confirmStartFreshAndReload(page: Page) {
  page.once("dialog", (dialog) => void dialog.accept());
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Start fresh" }).click(),
  ]);
}

/** Types a shell command and waits for an output line. */
async function expectOutput(page: Page, command: string, line: string) {
  await page.locator("textarea").focus();
  await page.keyboard.insertText(command);
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.bashWeb?.readLines().map((text) => text.trim())))
    .toContain(line);
}

/** A plain IndexedDB connection, with no Waffle locks, that stays open until closed. */
function openRawConnection(page: Page, name: string) {
  return page.evaluate(
    (workspace) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(workspace);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          Object.assign(window, { rawConnection: request.result });
          resolve();
        };
      }),
    name,
  );
}

function storedName(page: Page, name: string) {
  return page.evaluate(
    async (workspace) => (await indexedDB.databases()).some((db) => db.name === workspace),
    name,
  );
}

test("a foreign database named like the workspace is left untouched and the shell starts", async ({
  page,
}) => {
  const name = `bash-web-foreign-${randomUUID()}`;
  await seedOrigin(page);
  await foreignDatabase(page, name, "seed");
  const query = new URLSearchParams({ test: "1", renderer: "canvas", workspace: name });
  await navigateTestPage(page, `/?${query}`);
  await startupReady(page);
  await expect(page.getByRole("button", { name: "Start fresh" })).toHaveCount(0);
  await page.evaluate(() => window.bashWeb?.dispose());
  expect(await foreignDatabase(page, name)).toEqual({ stores: ["foreign"], value: "owner-data" });
});

test("Start fresh refuses to delete a foreign database that shares legacy store names", async ({
  page,
}) => {
  const name = `bash-web-collision-${randomUUID()}`;
  const collisionStores = ["metadata", "journal", "data", "app-settings"] as const;
  await seedOrigin(page);
  await foreignDatabase(page, name, "seed", collisionStores, "app-settings");
  const query = new URLSearchParams({ test: "1", renderer: "canvas", workspace: name });
  await navigateTestPage(page, `/?${query}`);
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  await confirmStartFresh(page);
  await expect(page.getByRole("alert")).toContainText("found no saved workspace to delete");
  await expect(page.getByRole("button", { name: "Start fresh" })).toBeEnabled();
  await page.evaluate(() => window.bashWeb?.dispose());
  expect(await foreignDatabase(page, name, "read", collisionStores, "app-settings")).toEqual({
    stores: ["app-settings", "data", "journal", "metadata"],
    value: "owner-data",
  });
});

test("Start fresh deletes an old-format workspace and reloads into a working shell", async ({
  page,
}) => {
  const { name } = await failedStartup(page, "deleted");
  await expect(page.getByRole("alert")).toContainText("cannot be opened");
  // Declining the confirmation keeps the stored data.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await page.getByRole("button", { name: "Start fresh" }).click();
  expect(await storedName(page, name)).toBe(true);
  await confirmStartFreshAndReload(page);
  await startupReady(page);
  expect(await page.evaluate(() => window.bashWeb?.snapshot().state)).toBe("ready");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expectOutput(page, "printf 'started-fresh\\n'", "started-fresh");
  expect(await storedName(page, name)).toBe(false);
});

async function expectBusyStartFresh(page: Page) {
  await confirmStartFresh(page);
  await expect(page.getByRole("alert")).toContainText("open in another tab");
  await expect(page.getByRole("button", { name: "Start fresh" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Restart", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Restart session" })).toBeEnabled();
}

test("Start fresh reports a connection that keeps the old workspace open instead of waiting silently", async ({
  page,
}) => {
  const { name, query } = await failedStartup(page, "blocked");
  await openRawConnection(page, name);
  await expectBusyStartFresh(page);
  // Retrying while the blocking connection is still open must stay responsive and re-enable buttons.
  await expectBusyStartFresh(page);
  // The browser finishes the queued delete once the connection closes.
  await page.evaluate(() =>
    (window as unknown as { rawConnection: IDBDatabase }).rawConnection.close(),
  );
  await expect.poll(() => storedName(page, name)).toBe(false);
  await navigateTestPage(page, `/?${query}`);
  await startupReady(page);
});

test("Start fresh is offered for the default workspace even with a storage selector in the URL", async ({
  page,
}) => {
  // Outside test mode the demo ignores ?storage=opfs and opens its default IndexedDB workspace.
  await oldFormatWorkspace(page, "waffle-workspace");
  await navigateTestPage(page, "/?storage=opfs&renderer=canvas");
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  await expect(page.getByRole("button", { name: "Start fresh" })).toBeVisible();
});

opfsTest("Start fresh keeps a healthy OPFS workspace of the same name", async ({ page }) => {
  const name = `bash-web-start-fresh-opfs-${randomUUID()}`;
  const opfs = new URLSearchParams({
    test: "1",
    renderer: "canvas",
    storage: "opfs",
    workspace: name,
  });
  await navigateTestPage(page, `/?${opfs}`);
  await startupReady(page);
  await page.evaluate(() => window.bashWeb?.submit("printf 'opfs-kept\\n' > /home/guest/kept.txt"));
  await page.evaluate(() => window.bashWeb?.dispose());
  // An old-format IndexedDB workspace of the same name fails the default storage.
  await oldFormatWorkspace(page, name);
  await navigateTestPage(
    page,
    `/?${new URLSearchParams({ test: "1", renderer: "canvas", workspace: name })}`,
  );
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  await confirmStartFreshAndReload(page);
  await startupReady(page);
  expect(await page.evaluate(() => window.bashWeb?.snapshot().state)).toBe("ready");
  await page.evaluate(() => window.bashWeb?.dispose());
  // The OPFS workspace still has its file.
  await navigateTestPage(page, `/?${opfs}`);
  await startupReady(page);
  await expectOutput(page, "cat /home/guest/kept.txt", "opfs-kept");
});
