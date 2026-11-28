import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { familyProgramNames, familyWasmPath } from "../family-assets.ts";

const { basePackages } = await import("../../../.build/node/api.mjs");
const programs = basePackages.flatMap((family) => family.programs);

test("the published program inventory matches the declared guest routes", () => {
  const names = programs.map((program) => program.path.slice(program.path.lastIndexOf("/") + 1));
  assert.deepEqual(names.toSorted(), familyProgramNames.toSorted());
  for (const name of names) assert.ok(existsSync(familyWasmPath(name)), name);
  assert.throws(() => familyWasmPath("not-a-published-program"), /Unknown family program/);
});
