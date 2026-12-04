import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { createWaffleRunner } from "./waffle-compat.ts";

const fixture: {
  bash: string;
  env: Record<string, string>;
  cases: { id: string; script: string; status: number; stdoutHex: string }[];
  pending: { id: string; script: string; engineStatus: number }[];
} = JSON.parse(
  readFileSync(new URL("fixtures/shell-arithmetic-elements.json", import.meta.url), "utf8"),
);
assert.equal(fixture.bash, "5.3.15(1)-release");
const directory = resolve(process.env.CARGO_TARGET_DIR ?? ".build/shell", "wasm32-wasip1/release");
const runner = await createWaffleRunner({
  modulePath: resolve(directory, "shell-runtime.wasm"),
  fixtureDirectory: directory,
  tmp: "/tmp/spec",
  env: fixture.env,
});

for (const item of fixture.cases)
  test(`arithmetic elements ${item.id}`, async () => {
    const actual = await runner(item.script);
    assert.equal(actual.crash, undefined);
    assert.equal(actual.status, item.status);
    assert.equal(actual.stdout.toString("hex"), item.stdoutHex);
  });

// Bash writes these elements; the engine still reports them unsupported.
for (const item of fixture.pending)
  test(`arithmetic elements pending ${item.id}`, async () => {
    const actual = await runner(item.script);
    assert.equal(actual.status, item.engineStatus);
    assert.equal(actual.stdout.length, 0);
  });
