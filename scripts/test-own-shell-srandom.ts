import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { releaseShellRunner } from "./release-shell-runner.ts";

const fixture: {
  bash: string;
  cases: { id: string; script: string; status: number; stdout: string; stderr: string }[];
} = JSON.parse(readFileSync(new URL("fixtures/shell-srandom.json", import.meta.url), "utf8"));
assert.equal(fixture.bash, "5.3.15(1)-release");
const run = await releaseShellRunner();
for (const entry of fixture.cases)
  test(`production Waffle SRANDOM: ${entry.id}`, async () => {
    const actual = await run(entry.script);
    assert.equal(actual.crash, undefined);
    assert.equal(actual.outputLimit, undefined);
    assert.equal(actual.status, entry.status);
    assert.equal(actual.stdout.toString(), entry.stdout);
    assert.equal(actual.stderr.toString(), entry.stderr);
  });
