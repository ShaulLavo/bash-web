import { createHash } from "node:crypto";
import { test, expect } from "@playwright/test";
import { navigateTestPage } from "./helpers/navigate-test-page.ts";

test.beforeEach(async ({ page }) => {
  await navigateTestPage(page, "/product-shell/session-job.html");
  await page.waitForFunction(() => Boolean(window.jobFixture));
});

test.afterEach(async ({ page }) => {
  await page.evaluate(() => window.jobFixture?.dispose());
});

test("a collapsed pane can start a job, remount its view, and send Ctrl+C", async ({ page }) => {
  const pane = page.locator("#terminal");
  const rendered = pane.locator("pre");
  const started = "/work space/quote's\nstarted\n";
  await expect(rendered).toHaveCount(0);
  await page.evaluate(() =>
    window.jobFixture.start(
      "pwd; printf 'started\\n'; read -r reply; printf '%s\\n' \"$reply\"; while :; do :; done",
    ),
  );
  await expect(rendered).toHaveCount(0);
  expect(await page.evaluate(() => window.jobFixture.roots())).toHaveLength(1);
  await page.evaluate(() => window.jobFixture.attach(true));
  await expect(rendered).toHaveText("");
  await page.evaluate(() => window.jobFixture.attach());
  await expect.poll(() => rendered.textContent()).toBe(started);
  await page.evaluate(() => {
    window.jobFixture.closeView();
    window.jobFixture.input("resumed\n");
  });
  await expect(rendered).toHaveCount(0);
  await page.evaluate(() => window.jobFixture.attach());
  await expect.poll(() => rendered.textContent()).toBe(started + "resumed\n");
  await page.evaluate(() => window.jobFixture.interrupt());
  expect(await page.evaluate(() => window.jobFixture.result())).toEqual({
    exitCode: 130,
    output: started + "resumed\n",
    truncated: false,
  });
  expect(await page.evaluate(() => window.jobFixture.roots())).toEqual([]);
  await page.evaluate(() => window.jobFixture.attach());
  await expect.poll(() => rendered.textContent()).toBe(started + "resumed\n");
});

test("disposing a live job acknowledges cleanup and leaves the runtime usable", async ({
  page,
}) => {
  await page.evaluate(() => window.jobFixture.start("printf 'ready\\n'; while :; do :; done"));
  await page.evaluate(() => window.jobFixture.attach());
  await expect(page.locator("#terminal pre")).toHaveText("ready");
  await page.evaluate(() => window.jobFixture.stop());
  expect(await page.evaluate(() => window.jobFixture.roots())).toEqual([]);
  expect(await page.evaluate(() => window.jobFixture.result())).toMatchObject({ exitCode: 137 });
  await page.evaluate(() => window.jobFixture.start("exit 23"));
  expect(await page.evaluate(() => window.jobFixture.result())).toMatchObject({ exitCode: 23 });
});

test("cancelling while guest admission is pending leaves no shell root", async ({ page }) => {
  const { url } = await page.evaluate(() => window.jobFixture.guest());
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  const starting = page.evaluate(() => window.jobFixture.start("exit 7")).catch(String);
  try {
    await requested.promise;
    await page.evaluate(() => window.jobFixture.cancelStart());
    expect(await starting).toContain("cancelled before worker startup");
    expect(await page.evaluate(() => window.jobFixture.roots())).toEqual([]);
  } finally {
    release.resolve();
  }
  await page.evaluate(() => window.jobFixture.start("exit 23"));
  expect(await page.evaluate(() => window.jobFixture.result())).toMatchObject({ exitCode: 23 });
});

test("the public worker and guest descriptor resolve to their staged bytes", async ({
  page,
  request,
}) => {
  const { guest, workerUrl } = await page.evaluate(async () => ({
    guest: await window.jobFixture.guest(),
    workerUrl: new URL(window.jobFixture.workerUrl, location.href).href,
  }));
  const [wasm, worker] = await Promise.all([request.get(guest.url), request.get(workerUrl)]);
  expect(wasm.ok()).toBe(true);
  expect(worker.ok()).toBe(true);
  expect(worker.headers()["content-type"]).toMatch(/javascript/);
  const bytes = await wasm.body();
  expect(bytes.byteLength).toBe(guest.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(guest.sha256);
  await page.route(guest.url, async (route) => {
    const response = await route.fetch();
    bytes[bytes.length - 1] ^= 1;
    await route.fulfill({ response, body: bytes });
  });
  await expect(page.evaluate(() => window.jobFixture.start("exit 23"))).rejects.toThrow(/SHA-256/);
  expect(await page.evaluate(() => window.jobFixture.roots())).toEqual([]);
  await page.unroute(guest.url);
  await page.evaluate(() => window.jobFixture.start("exit 23"));
  expect(await page.evaluate(() => window.jobFixture.result())).toMatchObject({ exitCode: 23 });
});
