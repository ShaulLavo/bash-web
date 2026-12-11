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

test("a workspace another tab owns fails WORKSPACE_BUSY and Restart opens it", async ({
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

/** Types a shell command and waits for an output line. */
async function expectOutput(page: Page, command: string, line: string) {
  await page.locator("textarea").focus();
  await page.keyboard.insertText(command);
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.bashWeb?.readLines().map((text) => text.trim())))
    .toContain(line);
}

/** The stores and Waffle metadata of the old-format database, opened without upgrading it. */
function oldFormatContents(page: Page, name: string) {
  return page.evaluate(async (workspace) => {
    const request = indexedDB.open(workspace);
    request.onupgradeneeded = () => request.transaction?.abort();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const metadata = db.transaction("metadata", "readonly").objectStore("metadata");
      const read = (key: string) =>
        new Promise<unknown>((resolve, reject) => {
          const get = metadata.get(key);
          get.onsuccess = () => resolve(get.result);
          get.onerror = () => reject(get.error);
        });
      const [owner, format] = await Promise.all([read("waffle:owner"), read("format")]);
      return { stores: Array.from(db.objectStoreNames).toSorted(), owner, format };
    } finally {
      db.close();
    }
  }, name);
}

function databaseNames(page: Page) {
  return page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name).toSorted());
}

const untouchedOldFormat = {
  stores: ["data", "journal", "metadata"],
  owner: "waffle-fast-workspace",
  format: "waffle-indexeddb-v0",
};

test("an old-format waffle-workspace database is left alone beside the default workspace", async ({
  page,
}) => {
  await oldFormatWorkspace(page, "waffle-workspace");
  // No workspace in the URL: the demo opens its default workspace.
  await navigateTestPage(page, "/?test=1&renderer=canvas");
  await startupReady(page);
  await expectOutput(page, "printf 'default-started\\n'", "default-started");
  await page.evaluate(() => window.bashWeb?.dispose());
  expect(await databaseNames(page)).toEqual(["waffle-diskfs-bash-web", "waffle-workspace"]);
  expect(await oldFormatContents(page, "waffle-workspace")).toEqual(untouchedOldFormat);

  // Choosing the old database by name shows the ordinary startup error and still deletes nothing.
  await navigateTestPage(page, "/?test=1&renderer=canvas&workspace=waffle-workspace");
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  await expect(page.getByRole("button", { name: "Restart session" })).toBeEnabled();
  await page.evaluate(() => window.bashWeb?.dispose());
  expect(await oldFormatContents(page, "waffle-workspace")).toEqual(untouchedOldFormat);
});
