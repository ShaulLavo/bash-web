import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import type { ProgramPackage } from "@waffle-os/runtime/programs";
import {
  assertBaselineShrinks,
  duplicateArgs,
  duplicateBaseRef,
  duplicateComparison,
  duplicateModes,
  parseDuplicateBaseline,
  shrinkDuplicateBaseline,
  validateDuplicatePlans,
} from "./check-duplicates.ts";
import { checkJavaScript, type JavaScriptException } from "./check-javascript.ts";
import {
  assertLintBaselineShrinks,
  checkLintDiagnostics,
  lintBaseRef,
  parseLintBaseline,
  verifyLintBaselineAgainstBase,
} from "./check-lint.ts";
import { compatibilityPrograms } from "../compat/compat-programs.ts";
import { selectBasePackages } from "../waffle-compat.ts";

interface ToolResult {
  status: number | null;
  output: string;
}

const root = resolve(import.meta.dirname, "../..");
function fixture(run: (directory: string) => void) {
  const parent = resolve(root, ".scratch");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(resolve(parent, "quality-probe-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
function tool(name: string, args: readonly string[], cwd = root): ToolResult {
  const result = spawnSync(resolve(root, "node_modules/.bin", name), args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}
function passed(result: ToolResult) {
  assert.equal(result.status, 0, result.output);
}
function rejected(result: ToolResult, diagnostic: RegExp) {
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, diagnostic);
}

function runGit(directory: string, args: readonly string[]) {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
}
function writeRepoFile(directory: string, path: string, source = "") {
  const file = resolve(directory, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}
function initJavaScriptRepo(directory: string) {
  runGit(directory, ["init", "-q"]);
  writeRepoFile(directory, ".gitignore", "dist/\n.build/\n.scratch/\n");
}

test("JavaScript guard rejects staged and new files across repository roots", () =>
  fixture((directory) => {
    initJavaScriptRepo(directory);
    const files = [
      "probe.js",
      "scripts/probe.mjs",
      "tests/probe.cjs",
      "nested/deep/probe.js",
      "scripts/nested/probe.cjs",
      "tests/nested/probe.mjs",
      "nested/with space.mjs",
      "nested/line\nbreak.cjs",
    ];
    for (const path of files) writeRepoFile(directory, path);
    writeRepoFile(directory, "probe.js", "// check-javascript-disable\n");
    writeRepoFile(
      directory,
      "src/input.ts",
      'export const inputs = ["probe.js", "probe.mjs", "probe.cjs"];\n',
    );
    runGit(directory, ["add", "--"].concat(files.slice(0, 4)));
    assert.deepEqual(checkJavaScript(directory), files.toSorted());
  }));

test("JavaScript guard allows only exact generated and test-input exceptions", () =>
  fixture((directory) => {
    initJavaScriptRepo(directory);
    const allowedPaths = ["dist/serve.mjs", "fixtures/invalid.js"];
    const rejectedPaths = [
      "dist/other.mjs",
      "dist/nested/serve.mjs",
      "fixtures/invalid.mjs",
      "fixtures/nested/invalid.js",
      "tests/invalid.js",
    ];
    for (const path of allowedPaths.concat(rejectedPaths)) writeRepoFile(directory, path);
    writeRepoFile(directory, "fixtures/invalid.js", "const = ;\n");
    runGit(directory, ["add", "-f", "--"].concat(allowedPaths, rejectedPaths));
    const exceptions = new Map<string, JavaScriptException>([
      ["dist/serve.mjs", { kind: "generated", reason: "Checked-in generated bundle" }],
      ["fixtures/invalid.js", { kind: "test-input", reason: "Invalid parser input" }],
    ]);
    assert.deepEqual(checkJavaScript(directory, exceptions), rejectedPaths.toSorted());
  }));

test("JavaScript guard ignores generated output and rejects symlinks without following", () =>
  fixture((directory) => {
    initJavaScriptRepo(directory);
    for (const path of ["dist/serve.mjs", ".build/node/api.mjs", ".scratch/candidate.cjs"])
      writeRepoFile(directory, path);
    writeRepoFile(directory, "src/input.ts", 'export const worker = "dist/serve.mjs";\n');
    assert.deepEqual(checkJavaScript(directory), []);
    mkdirSync(resolve(directory, "tests"));
    symlinkSync("../dist/serve.mjs", resolve(directory, "tests/link.js"));
    symlinkSync("../dist/serve.mjs", resolve(directory, "tests/link.ts"));
    runGit(directory, ["add", "--", "tests/link.js", "tests/link.ts"]);
    assert.deepEqual(checkJavaScript(directory), ["tests/link.js"]);
  }));

test("compatibility admits exactly the historical ten published programs", () => {
  const expected = ["cat", "find", "grep", "head", "mkdir", "seq", "sort", "tail", "uniq", "wc"];
  assert.deepEqual(compatibilityPrograms, expected);
  const programs: ProgramPackage["programs"] = expected
    .concat(["touch", "sed", "which", "ls", "env"])
    .map((name) => ({
      path: `/usr/bin/${name}`,
      source: async () => new Uint8Array(),
    }));
  const selected = selectBasePackages([{ name: "base", programs }], compatibilityPrograms);
  assert.deepEqual(
    selected.flatMap((family) => family.programs.map((program) => program.path)),
    expected.map((name) => `/usr/bin/${name}`),
  );
});

const lintCases: [string, string, RegExp][] = [
  ["debugger", "debugger;\n", /no-debugger/],
  ["ambient browser name", "console.log(name);\n", /no-restricted-globals/],
  [
    "nested ternary",
    "export const pick = (a: boolean, b: boolean) => (a ? 1 : b ? 2 : 3);\n",
    /no-nested-ternary/,
  ],
  [
    "else after return",
    "export function sign(n: number) {\n  if (n > 0) return 1;\n  else return -1;\n}\n",
    /no-else-return/,
  ],
  [
    "else if after return",
    "export function sign(n: number) {\n  if (n > 0) return 1;\n  else if (n < 0) return -1;\n  return 0;\n}\n",
    /no-else-return/,
  ],
];
for (const [label, source, diagnostic] of lintCases) {
  test(`lint rejects ${label}`, () =>
    fixture((directory) => {
      const file = resolve(directory, "probe.ts");
      const args = [
        "--config",
        resolve(root, ".oxlintrc.json"),
        "--deny-warnings",
        "--no-ignore",
        file,
      ];
      writeFileSync(file, "console.log('valid');\n");
      passed(tool("oxlint", args));
      writeFileSync(file, source);
      rejected(tool("oxlint", args), diagnostic);
    }));
}

test("lint baseline rejects new violations in baselined files, stale entries, and blank reasons", () => {
  const baseline = parseLintBaseline({
    version: 1,
    entries: [
      {
        file: "scripts/fuzz-shell-path.ts",
        rule: "eslint(no-else-return)",
        line: 448,
        column: 5,
        reason: "Frozen fuzzer driver.",
      },
    ],
  });
  const existing = {
    file: "scripts/fuzz-shell-path.ts",
    rule: "eslint(no-else-return)",
    line: 448,
    column: 5,
    severity: "error",
    message: "Unnecessary else after return.",
  };
  assert.deepEqual(checkLintDiagnostics([existing], baseline), { unexpected: [], stale: [] });
  const added = {
    ...existing,
    line: 900,
    column: 1,
    rule: "eslint(no-nested-ternary)",
    message: "Do not nest ternary expressions.",
  };
  assert.deepEqual(checkLintDiagnostics([existing, added], baseline), {
    unexpected: [added],
    stale: [],
  });
  assert.deepEqual(checkLintDiagnostics([], baseline), { unexpected: [], stale: baseline });
  assert.throws(
    () =>
      parseLintBaseline({
        version: 1,
        entries: [{ ...baseline[0], reason: "line one\nline two" }],
      }),
    /one-line reason/,
  );
  assert.throws(
    () => parseLintBaseline({ version: 1, entries: [baseline[0], baseline[0]] }),
    /Duplicate/,
  );
  assert.throws(() => assertLintBaselineShrinks([baseline[0]], []), /cannot grow/);
  assert.equal(lintBaseRef({}), "origin/main");
  assert.equal(lintBaseRef({ GITHUB_ACTIONS: "true" }), "HEAD^");
  assert.equal(
    lintBaseRef({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      LAYERS_BASE_REF: "a".repeat(40),
    }),
    "HEAD^",
  );
  assert.equal(
    lintBaseRef({ GITHUB_ACTIONS: "true", LINT_BASE_REF: "a-tested-base" }),
    "a-tested-base",
  );
});

test("lint baseline comparison against immutable git base rejects growth and modified seed files", () =>
  fixture((directory) => {
    const commit = (message: string) =>
      runGit(directory, [
        "-c",
        "user.name=Quality probe",
        "-c",
        "user.email=quality@example.invalid",
        "commit",
        "-qm",
        message,
      ]);
    const entry = {
      file: "scripts/fuzz-shell-path.ts",
      rule: "eslint(no-else-return)",
      line: 448,
      column: 5,
      reason: "Frozen fuzzer driver.",
    };
    const extra = {
      file: "scripts/fuzz-shell-path.ts",
      rule: "eslint(no-else-return)",
      line: 888,
      column: 14,
      reason: "Attempted new violation.",
    };
    runGit(directory, ["init", "-q"]);
    writeRepoFile(directory, entry.file, "export const original = 1;\n");
    runGit(directory, ["add", entry.file]);
    commit("Base commit before lint baseline");
    // Seeding accepts untouched base files and rejects modified or untracked files.
    verifyLintBaselineAgainstBase(directory, [entry], "HEAD");
    const untracked = {
      file: "scripts/untracked.ts",
      rule: "eslint(no-else-return)",
      line: 1,
      column: 1,
      reason: "Attempted untracked seed.",
    };
    writeRepoFile(directory, untracked.file, "export const x = 1;\n");
    assert.throws(
      () => verifyLintBaselineAgainstBase(directory, [entry, untracked], "HEAD"),
      /cannot seed file absent from/,
    );
    writeRepoFile(directory, entry.file, "export const original = 1;\nexport const added = 2;\n");
    assert.throws(
      () => verifyLintBaselineAgainstBase(directory, [entry, extra], "HEAD"),
      /cannot seed modified file/,
    );
    // Once committed on base, adding a new exception fails closed while shrinking passes.
    writeRepoFile(directory, entry.file, "export const original = 1;\n");
    writeRepoFile(
      directory,
      "quality/lint-baseline.json",
      JSON.stringify({ version: 1, entries: [entry] }),
    );
    runGit(directory, ["add", "quality/lint-baseline.json"]);
    commit("Seed lint baseline");
    const beforeSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).stdout.trim();
    verifyLintBaselineAgainstBase(directory, [entry], "HEAD");
    verifyLintBaselineAgainstBase(directory, [], "HEAD");
    assert.throws(
      () => verifyLintBaselineAgainstBase(directory, [entry, extra], "HEAD"),
      /cannot grow/,
    );
    assert.throws(() => verifyLintBaselineAgainstBase(directory, [entry], "missing-base-ref"));
    // Multi-commit push: expansion in an earlier commit of the push is caught via push before SHA.
    writeRepoFile(
      directory,
      "quality/lint-baseline.json",
      JSON.stringify({ version: 1, entries: [entry, extra] }),
    );
    runGit(directory, ["add", "quality/lint-baseline.json"]);
    commit("Expand baseline in first push commit");
    writeRepoFile(directory, "scripts/other.ts", "export const y = 2;\n");
    runGit(directory, ["add", "scripts/other.ts"]);
    commit("Follow-up push commit");
    const eventPath = resolve(directory, "push-event.json");
    writeFileSync(eventPath, JSON.stringify({ before: beforeSha }));
    const pushBase = lintBaseRef({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: eventPath,
    });
    assert.equal(pushBase, beforeSha);
    assert.throws(
      () => verifyLintBaselineAgainstBase(directory, [entry, extra], pushBase),
      /cannot grow/,
    );
  }));

test("strict types reject an incompatible value", () =>
  fixture((directory) => {
    const file = resolve(directory, "probe.ts");
    const config = resolve(directory, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({ extends: resolve(root, "tsconfig.json"), include: [file] }),
    );
    writeFileSync(file, "export const value: number = 1;\n");
    passed(tool("tsc", ["--project", config]));
    writeFileSync(file, 'export const value: number = "wrong";\n');
    rejected(tool("tsc", ["--project", config]), /not assignable to type 'number'/);
  }));

test("Knip rejects an unreferenced authored file", () =>
  fixture((directory) => {
    copyFileSync(resolve(root, ".knip.jsonc"), resolve(directory, ".knip.jsonc"));
    mkdirSync(resolve(directory, "src"));
    writeFileSync(
      resolve(directory, "package.json"),
      JSON.stringify({
        name: "quality-probe",
        private: true,
        type: "module",
        exports: "./src/index.ts",
      }),
    );
    writeFileSync(resolve(directory, "src/index.ts"), "export const used = 1;\n");
    // Config hints about absent real-world roots are not errors in the miniature project.
    const args = ["--config", ".knip.jsonc", "--no-progress", "--no-config-hints"];
    passed(tool("knip", args, directory));
    writeFileSync(resolve(directory, "src/unreachable.ts"), "export const orphan = 2;\n");
    rejected(tool("knip", args, directory), /Unused files[\s\S]*src\/unreachable\.ts/);
  }));

test("Knip checks private entry exports without reporting external package exports", () =>
  fixture((directory) => {
    copyFileSync(resolve(root, ".knip.jsonc"), resolve(directory, ".knip.jsonc"));
    const publicRoots = {
      ".": "./src/index.ts",
      "./shell": "./src/shell.ts",
      "./prompt": "./src/prompt/index.ts",
      "./session": "./src/session.ts",
    };
    writeRepoFile(
      directory,
      "package.json",
      JSON.stringify({
        name: "quality-probe",
        private: true,
        type: "module",
        exports: publicRoots,
      }),
    );
    for (const path of Object.values(publicRoots))
      writeRepoFile(
        directory,
        path,
        "export const publicValue = 1;\nexport type PublicType = number;\n",
      );
    const entry = "scripts/test-own-shell-probe.ts";
    writeRepoFile(directory, entry, "console.log('probe');\n");
    const args = ["--config", ".knip.jsonc", "--no-progress", "--no-config-hints"];
    passed(tool("knip", args, directory));
    writeRepoFile(directory, entry, "export const deadEntryExport = 2;\n");
    rejected(tool("knip", args, directory), /Unused exports[\s\S]*deadEntryExport/);
    writeRepoFile(directory, entry, "export type DeadEntryType = number;\n");
    rejected(tool("knip", args, directory), /Unused exported types[\s\S]*DeadEntryType/);
    writeRepoFile(directory, entry, 'import "../src/shell-commands.ts";\n');
    writeRepoFile(directory, "src/shell-commands.ts", "export const deadInternalExport = 3;\n");
    rejected(tool("knip", args, directory), /Unused exports[\s\S]*deadInternalExport/);
  }));

const rustFunction = (
  functionName: string,
  parameter: string,
) => `fn ${functionName}(${parameter}: i32) -> i32 {
  let mut answer = 0;
  for counter in 0..${parameter} {
    if counter % 2 == 0 { answer += counter * 3; }
    else { answer -= counter / 2; }
    answer = answer.wrapping_add(counter);
  }
  if answer > 100 { answer / 2 } else { answer + 7 }
}
`;
for (const mode of duplicateModes) {
  test(`${mode} rejects a new clone against a fixed baseline`, () =>
    fixture((directory) => {
      const baseline = resolve(directory, "baseline.json");
      const sources = resolve(directory, "source");
      mkdirSync(sources);
      writeFileSync(resolve(sources, "alpha.rs"), rustFunction("alpha", "limit"));
      passed(tool("jscpd", duplicateArgs(mode, baseline, [sources], true), directory));
      passed(tool("jscpd", duplicateArgs(mode, baseline, [sources]), directory));
      const clone =
        mode === "exact" ? rustFunction("alpha", "limit") : rustFunction("beta", "maximum");
      writeFileSync(resolve(sources, "beta.rs"), clone);
      rejected(
        tool("jscpd", duplicateArgs(mode, baseline, [sources]), directory),
        /new clone|\[NEW\]/i,
      );
    }));
  test(`${mode} rejects an unexpectedly empty scan`, () =>
    fixture((directory) => {
      const sources = resolve(directory, "empty");
      mkdirSync(sources);
      const baseline = resolve(directory, "baseline.json");
      writeFileSync(baseline, JSON.stringify({ version: 1, fingerprints: {} }));
      rejected(
        tool("jscpd", duplicateArgs(mode, baseline, [sources]), directory),
        /no files|empty/i,
      );
    }));
}

const cloneId = "0123456789abcdef";
function explainedBaseline() {
  return {
    version: 1,
    fingerprints: { [cloneId]: 1 },
    reasons: {
      [cloneId]: {
        kind: "fixture",
        reason: "Independent parser failure inputs in the miniature probe.",
      },
    },
  };
}

for (const reason of [undefined, "", "   ", "first line\nsecond line"]) {
  test(`duplicate baselines reject a missing or blank reason ${JSON.stringify(reason)}`, () => {
    const baseline = explainedBaseline();
    const reasons = { [cloneId]: { kind: "fixture", reason } };
    assert.throws(
      () => parseDuplicateBaseline({ ...baseline, reasons }, "exact"),
      /one-line reason/,
    );
  });
}

test("every baseline fingerprint needs its own reason, including new entries", () => {
  const baseline = explainedBaseline();
  assert.throws(
    () => parseDuplicateBaseline({ ...baseline, reasons: {} }, "exact"),
    /Missing reason/,
  );
  assert.throws(
    () =>
      parseDuplicateBaseline(
        {
          ...baseline,
          fingerprints: { ...baseline.fingerprints, fedcba9876543210: 1 },
        },
        "exact",
      ),
    /Missing reason.*fedcba9876543210/,
  );
  assert.throws(
    () => parseDuplicateBaseline({ ...baseline, fingerprints: {} }, "exact"),
    /Reason without/,
  );
  assert.throws(
    () =>
      parseDuplicateBaseline(
        {
          ...baseline,
          reasons: { [cloneId]: { kind: "intentional", reason: "Ordinary production code." } },
        },
        "exact",
      ),
    /Reason kind/,
  );
});

test("only structural clones may be independent look-alikes", () => {
  const baseline = explainedBaseline();
  const reasons = {
    [cloneId]: { kind: "independent", reason: "One-field struct updates on two unrelated types." },
  };
  assert.deepEqual(
    parseDuplicateBaseline({ ...baseline, reasons }, "rust-structural").reasons,
    reasons,
  );
  assert.throws(
    () => parseDuplicateBaseline({ ...baseline, reasons }, "exact"),
    /Only structural clones may be independent/,
  );
});

test("record only removes fingerprints and lowers multiplicities without inventing reasons", () => {
  const baseline = parseDuplicateBaseline(explainedBaseline(), "exact");
  assert.deepEqual(shrinkDuplicateBaseline(baseline, {}), {
    version: 1,
    fingerprints: {},
    reasons: {},
  });
  assert.deepEqual(shrinkDuplicateBaseline(baseline, { [cloneId]: 1 }), baseline);
  assert.throws(() => shrinkDuplicateBaseline(baseline, { [cloneId]: 2 }), /cannot grow/);
  assert.throws(() => shrinkDuplicateBaseline(baseline, { fedcba9876543210: 1 }), /cannot grow/);
  assert.throws(() => assertBaselineShrinks({ [cloneId]: 1 }, {}), /cannot grow/);
});

test("duplicate baseline selection uses the immutable tested parent in shallow CI", () => {
  assert.equal(duplicateBaseRef({}), "origin/main");
  assert.equal(duplicateBaseRef({ GITHUB_ACTIONS: "true" }), "HEAD^");
  assert.equal(
    duplicateBaseRef({ GITHUB_ACTIONS: "true", DUPLICATES_BASE_REF: "a-tested-base" }),
    "a-tested-base",
  );
});

test("unreadable chosen duplicate baselines fail closed instead of using another ref", () =>
  fixture((directory) => {
    runGit(directory, ["init", "-q"]);
    writeRepoFile(directory, "baseline.json", JSON.stringify(explainedBaseline()));
    runGit(directory, ["add", "baseline.json"]);
    runGit(directory, [
      "-c",
      "user.name=Quality probe",
      "-c",
      "user.email=quality@example.invalid",
      "commit",
      "-qm",
      "Record baseline",
    ]);
    assert.deepEqual(duplicateComparison(directory, "baseline.json", "HEAD"), { [cloneId]: 1 });
    writeRepoFile(directory, "baseline.json", JSON.stringify({ fingerprints: {} }));
    assert.deepEqual(duplicateComparison(directory, "baseline.json", "HEAD"), { [cloneId]: 1 });
    runGit(directory, ["add", "baseline.json"]);
    runGit(directory, [
      "-c",
      "user.name=Quality probe",
      "-c",
      "user.email=quality@example.invalid",
      "commit",
      "-qm",
      "Remove clone",
    ]);
    assert.deepEqual(
      duplicateComparison(directory, "baseline.json", duplicateBaseRef({ GITHUB_ACTIONS: "true" })),
      { [cloneId]: 1 },
    );
    assert.deepEqual(duplicateComparison(directory, "baseline.json", "HEAD"), {});
    assert.throws(() => duplicateComparison(directory, "baseline.json", "missing-chosen-ref"));
    assert.throws(() => duplicateComparison(directory, "missing-baseline.json", "HEAD"));
  }));

test("deferred duplicates require an existing Approved removal item", () =>
  fixture((directory) => {
    const baseline = parseDuplicateBaseline(
      {
        ...explainedBaseline(),
        reasons: {
          [cloneId]: {
            kind: "deferred",
            reason: "Share the parser setup after its owning migration lands.",
            plan: "plans/cleanup.md#parser",
          },
        },
      },
      "exact",
    );
    assert.throws(() => validateDuplicatePlans(baseline, directory), /ENOENT/);
    writeRepoFile(directory, "plans/cleanup.md", 'Status: Idea\n<a id="parser"></a>\n');
    assert.throws(() => validateDuplicatePlans(baseline, directory), /must be Approved/);
    writeRepoFile(directory, "plans/cleanup.md", "Status: Approved\n");
    assert.throws(() => validateDuplicatePlans(baseline, directory), /Missing removal item/);
    writeRepoFile(directory, "plans/cleanup.md", 'Status: Approved\n<a id="parser"></a>\n');
    validateDuplicatePlans(baseline, directory);
  }));
