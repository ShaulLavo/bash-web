import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { TestContext } from "node:test";

/**
 * Owns a test's scratch directory and processes on every exit path. If the process exits,
 * including on SIGINT (status 130) or SIGTERM (status 143), `stop` runs synchronously and the
 * scratch is removed. After the test, `settle` (default: `stop`) runs, the scratch is removed
 * and the process handlers are detached.
 */
export function ownTestScratch(
  t: TestContext,
  scratch: string,
  { stop, settle = async () => stop() }: { stop(): void; settle?(): Promise<void> },
): void {
  const exitCleanup = () => {
    stop();
    rmSync(scratch, { recursive: true, force: true });
  };
  const onInt = () => process.exit(130);
  const onTerm = () => process.exit(143);
  process.once("exit", exitCleanup);
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  t.after(async () => {
    await settle();
    await rm(scratch, { recursive: true, force: true });
    process.off("exit", exitCleanup);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  });
}
