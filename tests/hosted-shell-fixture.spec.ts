import { test, type Page } from "@playwright/test";
import { navigateTestPage } from "./helpers/navigate-test-page.ts";
import { checkPromptHookResult } from "./helpers/prompt-hook-assertions.ts";
import { compilePromptHookProof, promptHookBody } from "./helpers/prompt-hook-fixture.ts";
import { checkPromptStatusReceipts } from "./helpers/prompt-status-receipts.ts";
import { compilePromptStatusFixture } from "./helpers/prompt-status-fixture.ts";

async function runProof(page: Page, source: string, property: string): Promise<unknown> {
  await navigateTestPage(page, "/test-fixture");
  return page.evaluate(
    async ({ source, property }) => {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        await import(url);
        return await Reflect.get(window, property);
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    { source, property },
  );
}

test("the prompt hook proof loads a verified guest from a Blob module", async ({ page }) => {
  const source = await compilePromptHookProof(promptHookBody);
  checkPromptHookResult(await runProof(page, source, "proof"));
});

test("the prompt status proof loads a verified guest from a Blob module", async ({ page }) => {
  const source = await compilePromptStatusFixture();
  checkPromptStatusReceipts(await runProof(page, source, "promptStatusProof"));
});
