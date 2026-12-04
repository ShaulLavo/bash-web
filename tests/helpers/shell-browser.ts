import { expect, type Page } from "./browser-test";

export async function command(page: Page, text: string) {
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

/** The terminal's rendered lines, trimmed. Throws when the page has no terminal test API. */
export function trimmedLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const api = window.bashWeb;
    if (!api) throw new Error("terminal test API is missing");
    return api.readLines().map((line) => line.trim());
  });
}

/** Waits until some rendered terminal line, trimmed, equals `text`. */
export async function output(page: Page, text: string) {
  await expect.poll(() => trimmedLines(page)).toContain(text);
}
