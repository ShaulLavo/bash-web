import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { partitionTypecheckRoots, readTypecheckProject } from "./typecheck-projects.ts";
import { nativeArtifactFiles } from "./ci-artifacts.ts";
import { discoverScoreboardTests } from "../scoreboard/scoreboard-tests.ts";

test("the existing shell check stays red if any producer or moved check fails or skips", () => {
  const workflow: unknown = parse(
    readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  assert.ok(workflow && typeof workflow === "object" && "jobs" in workflow);
  const jobs = workflow.jobs;
  assert.ok(jobs && typeof jobs === "object" && "shell" in jobs);
  const shell = jobs.shell;
  assert.ok(
    shell && typeof shell === "object" && "needs" in shell && "if" in shell && "steps" in shell,
  );
  assert.deepEqual(
    shell.needs,
    Object.keys(jobs).filter((key) => key !== "shell"),
  );
  assert.equal(shell.if, "always()");
  assert.ok(Array.isArray(shell.steps));
  assert.equal(shell.steps.length, 3);
  const gate: unknown = shell.steps.map(object).find((step) => step.id === "verdict");
  assert.ok(gate && typeof gate === "object" && "run" in gate && typeof gate.run === "string");
  assert.match(gate.run, /all\(\.\[\]; \.result == \$expected\)/);
  assert.match(gate.run, /expected=success/);
  assert.match(gate.run, /exit 1/);
});

test("Bun always runs the frozen install and caches only downloads", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /npm (ci|install)|package-lock|cache: npm/);
  assert.match(workflow, /key: bun-downloads-.*steps\.inputs\.outputs\.dependencies/);
  // A warm cache must never skip prepare's frozen install; only downloads are cached.
  assert.doesNotMatch(workflow, /path: node_modules|steps\.packages\./);
  const steps: unknown = parse(workflow)?.jobs?.prepare?.steps;
  assert.ok(Array.isArray(steps));
  const install = steps.filter(
    (step) => step?.run === "bun install --frozen-lockfile --ignore-scripts",
  );
  assert.equal(install.length, 1);
  assert.equal(install[0].if, undefined);
});

test("native and WASI producers always execute instead of restoring successful results", () => {
  const text = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.doesNotMatch(
    text,
    /id: (binaries|checked)|wasi-checked-|key: native-|steps\.(binaries|checked)/,
  );
  assert.match(text, /npm run test:shell:wasi -- --prebuilt \.build\/ci-native/);
  assert.match(text, /-p shell-engine -p shell-compat-fixtures\b/);
  assert.match(text, /node scripts\/ci\/ci-artifacts\.ts pack \.build\/ci-native/);
  const action = readFileSync(
    new URL("../../.github/actions/native/action.yml", import.meta.url),
    "utf8",
  );
  assert.match(action, /node scripts\/ci\/ci-artifacts\.ts stage \.build\/ci-native/);
});

test("native artifact consumers install the pinned SDK before verifying guests", () => {
  const action = object(
    parse(
      readFileSync(new URL("../../.github/actions/native/action.yml", import.meta.url), "utf8"),
    ),
  );
  const steps = object(action.runs).steps;
  assert.ok(Array.isArray(steps));
  const entries = steps.map(object);
  const setup = entries.findIndex((step) => step.uses === "./.github/actions/wasi-sdk");
  const stage = entries.findIndex(
    (step) =>
      typeof step.run === "string" && step.run.includes("node scripts/ci/ci-artifacts.ts stage"),
  );
  assert.ok(setup >= 0 && setup < stage, "WASI SDK must be installed before artifact staging");
  assert.equal(entries[setup].if, undefined, "SDK setup must not be conditional");
  for (const job of Object.values(jobs())) {
    const jobSteps = object(job).steps;
    assert.ok(Array.isArray(jobSteps));
    const uses = jobSteps.map(object).map((step) => step.uses);
    if (!uses.includes("./.github/actions/native")) continue;
    assert.ok(!uses.includes("./.github/actions/wasi-sdk"), "restore owns its SDK prerequisite");
  }
});

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function artifactDownload(steps: unknown): Record<string, unknown> {
  assert.ok(Array.isArray(steps));
  const download = steps.map(object).find((step) => step.uses === "actions/download-artifact@v8");
  assert.ok(download);
  assert.equal(object(download.with)["digest-mismatch"], "error");
  return object(download.with);
}

function assertPreStepEnv(env: unknown, scope: string) {
  if (!env) return;
  for (const [key, value] of Object.entries(object(env))) {
    if (typeof value !== "string") continue;
    for (const expression of value.matchAll(/\$\{\{(.*?)\}\}/gs))
      assert.doesNotMatch(
        expression[1].replace(/'(?:[^']|'')*'/g, ""),
        /\brunner\s*(?:\.|\[)/,
        `${scope}.${key}: runner context is unavailable before steps`,
      );
  }
}

test("runner context is rejected in workflow/job env rather than step env", () => {
  const expression = "${{ runner.temp }}/engine-layers.json";
  assert.throws(
    () => assertPreStepEnv({ OUTPUT: expression }, "jobs.fixture.env"),
    /jobs\.fixture\.env\.OUTPUT: runner context is unavailable before steps/,
  );
  assert.doesNotThrow(() =>
    assertPreStepEnv({ LITERAL: "runner.temp", QUOTED: "${{ 'runner.temp' }}" }, "env"),
  );
  const workflow = object(
    parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")),
  );
  assertPreStepEnv(workflow.env, "env");
  for (const [id, job] of Object.entries(object(workflow.jobs)))
    assertPreStepEnv(object(job).env, `jobs.${id}.env`);
});

function jobs() {
  return object(
    object(parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")))
      .jobs,
  );
}

function commands(job: unknown): string {
  const steps = object(job).steps;
  assert.ok(Array.isArray(steps));
  return steps
    .map((step: unknown) => object(step).run)
    .filter((run): run is string => typeof run === "string")
    .join("\n");
}

test("the actual aggregate shell command rejects each non-success result in every position", () => {
  const workflowJobs = jobs();
  const aggregate = object(workflowJobs.shell);
  assert.equal(aggregate.if, "always()");
  const needs = aggregate.needs;
  assert.ok(Array.isArray(needs));
  assert.ok(Array.isArray(aggregate.steps));
  const command = object(aggregate.steps.map(object).find((step) => step.id === "verdict")).run;
  assert.equal(typeof command, "string");
  assert.ok(typeof command === "string");
  const evaluate = (results: readonly string[], code = "true") => {
    const status = Object.fromEntries(needs.map((key, index) => [key, results[index]]));
    return spawnSync("bash", ["-euc", command], {
      env: {
        ...process.env,
        MAIN_SOURCE: "",
        MAIN_QUALIFICATION: status["main-qualification"],
        CODE: code,
        PREPARE: status.prepare,
        QUALITY: status.quality,
        RESULTS: JSON.stringify(
          Object.fromEntries(needs.map((key) => [key, { result: status[key] }])),
        ),
      },
    }).status;
  };
  const successful = needs.map((key) => (key === "main-qualification" ? "skipped" : "success"));
  assert.equal(evaluate(successful), 0);
  for (const failure of ["failure", "skipped", "cancelled"]) {
    for (const position of needs.keys()) {
      if (needs[position] === "main-qualification" && failure === "skipped") continue;
      assert.notEqual(
        evaluate(successful.map((value, index) => (index === position ? failure : value))),
        0,
      );
    }
  }
  const docs = needs.map((key) => (["prepare", "quality"].includes(key) ? "success" : "skipped"));
  assert.equal(evaluate(docs, "false"), 0);
  assert.notEqual(evaluate(docs, "true"), 0);
  assert.notEqual(evaluate(docs, ""), 0);
  const prepareSteps = object(workflowJobs.prepare).steps;
  assert.ok(Array.isArray(prepareSteps));
  const guarded = prepareSteps.map(object);
  const uploadJs = guarded.findIndex(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      object(step.with).name === "javascript-${{ github.sha }}",
  );
  assert.ok(uploadJs >= 0);
  for (const step of guarded.slice(uploadJs + 1)) {
    assert.equal(
      step.if,
      "github.event_name != 'pull_request' || steps.paths.outputs.code == 'true'",
    );
  }
});

test("each moved current-main gate has one owner", () => {
  const workflowJobs = jobs();
  const expected: Record<string, readonly string[]> = {
    prepare: [
      "sources:browser",
      "build:worker",
      "build:node-harness",
      "build:shell",
      "build:test-guest",
      "build:test-grep",
      "prepare:wasi-tests",
      "check:capabilities",
    ],
    quality: [
      "test:check-layers",
      "check:layers",
      "typecheck:layers",
      "quality:js",
      "test:ci",
      "test:guest-build",
      "typecheck:guest-build",
      "typecheck:ci",
    ],
    wasi: ["check:rust", "test:shell:wasi", "test:terminal:display"],
    browser: [
      "build:browser:assets:ci",
      "test:git:browser",
      "test:runtime:terminal",
      "test:browser",
    ],
    "own-shell-scoreboard": ["test:shell:scoreboard:prebuilt"],
    "own-shell-observation": ["compat:shell:prebuilt"],
  };
  const ownership = Object.entries(workflowJobs)
    .filter(([owner]) => owner !== "main-qualification")
    .flatMap(([owner, job]) =>
      Array.from(commands(job).matchAll(/npm run ([\w:-]+)/g), (match) => ({
        owner,
        command: match[1],
      })),
    );
  for (const [owner, gates] of Object.entries(expected)) {
    for (const command of gates)
      assert.deepEqual(
        ownership.filter((entry) => entry.command === command).map((entry) => entry.owner),
        [owner],
        command,
      );
  }
  const fuzz = commands(workflowJobs.wasi);
  for (const family of [
    "braces",
    "words",
    "arithmetic",
    "readonly",
    "substitutions",
    "parse-boundaries",
    "control-flow",
    "job-lifetime",
    "functions",
    "path",
    "printf",
    "echo",
  ])
    assert.equal(
      fuzz.match(new RegExp(`npm run fuzz:shell-${family}:ci\\b`, "g"))?.length,
      1,
      family,
    );
  assert.doesNotMatch(fuzz, /--shell \.build\/shell\/release\/shell-engine/);
  const browser = commands(workflowJobs.browser);
  assert.doesNotMatch(browser, /--workers|--grep|--project|--retries|--timeout/);
});

test("FreeBSD grep coverage runs in the WASI scoreboard", () => {
  const scripts = fileURLToPath(new URL("../", import.meta.url));
  const suite = resolve(scripts, "replay/test-own-shell-freebsd-grep.ts");
  assert.equal(discoverScoreboardTests(scripts).filter((file) => file === suite).length, 1);
  assert.ok(nativeArtifactFiles.includes("freebsd-grep.wasm"));
  assert.doesNotMatch(
    readFileSync(new URL("../../shell/Cargo.lock", import.meta.url), "utf8"),
    /^name = "waffle-grep"$/m,
  );
});

test("quality package recipes preserve complete current selections", () => {
  const pkg = object(
    JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")),
  );
  const scripts = object(pkg.scripts);
  assert.equal(object(pkg.devDependencies).unknot, "0.1.2");
  assert.equal(scripts.lint, "node scripts/ci/check-lint.ts && unknot .");
  assert.equal(scripts["typecheck:browser"], "tsc --noEmit -p tsconfig.browser.json");
  assert.equal(scripts.typecheck, "node scripts/ci/typecheck-projects.ts");
  assert.equal(scripts["test:ios:adapters"], "bun test ./tests/ios/*.unit.ts");
  assert.equal(commands(jobs().browser).match(/npm run test:ios:adapters\b/g)?.length, 1);
  assert.equal(
    scripts["quality:js"],
    "npm run test:browser:package && npm run test:prompt && npm run test:session && npm run format:check && npm run lint && npm run typecheck && npm run typecheck:prompt-consumer && npm run check:unused && npm run check:duplicates && npm run check:javascript && npm run test:quality-gates && node --test scripts/build/verification/test-family-routes.ts",
  );
  assert.equal(
    scripts["test:guest-build"],
    "node --test scripts/build/verification/test-wasi-build.ts scripts/build/verification/test-waffle-release-inputs.ts scripts/build/verification/test-waffle-host-interface.ts scripts/build/verification/test-verify-wasi-guests.ts scripts/build/verification/test-build-compat-control.ts scripts/build/verification/test-wasi-guest-path.ts scripts/build/verification/test-waffle-fixture-lifecycle.ts",
  );
  assert.match(String(scripts["test:shell:scoreboard"]), /build:node-harness/);
  assert.match(
    expanded(String(scripts["test:shell:scoreboard"])),
    /node scripts\/scoreboard\/scoreboard-tests\.ts/,
  );
  assert.doesNotMatch(expanded(String(scripts["test:shell:scoreboard"])), /scripts\/test-/);
});

test("typecheck recipes cover every root in its intended host environment", () => {
  const project = readTypecheckProject("tsconfig.json");
  const browser = readTypecheckProject("tsconfig.browser.json");
  const host = readTypecheckProject("tsconfig.bun.json");
  const roots = partitionTypecheckRoots(project.files, host.files);
  const source = resolve(import.meta.dirname, "../../src") + sep;
  assert.deepEqual(browser.types, project.types);
  assert.ok(!browser.types.includes("bun"));
  assert.deepEqual(host.types, ["node", "bun"]);
  assert.deepEqual(
    new Set(browser.files),
    new Set(project.files.filter((file) => file.startsWith(source))),
  );
  assert.ok(browser.files.every((file) => roots.dom.includes(file)));
  assert.deepEqual(
    new Set(host.files),
    new Set(
      [
        "scripts/browser/test-session-drain-ios.ts",
        "tests/ios/session-drain.ts",
        "tests/ios/session-drain-controls.ts",
        "tests/ios/session-drain-parity.ts",
        "tests/ios/session-drain.unit.ts",
        "tests/ios/session-drain-host.unit.ts",
        "tests/ios/session-drain-cli.unit.ts",
        "scripts/browser/test-prompt-hook-ios.ts",
        "tests/ios/prompt-hook-adapter.ts",
        "tests/ios/prompt-hook.unit.ts",
        "scripts/browser/test-prompt-status-ios.ts",
        "tests/ios/prompt-status-adapter.ts",
        "tests/ios/prompt-status.unit.ts",
        "tests/ios/host-diagnostic-delivery.ts",
        "tests/ios/host-diagnostic-delivery.unit.ts",
        "tests/ios/startup-diagnostics.ts",
        "tests/ios/startup-diagnostics-assets.ts",
        "tests/ios/startup-diagnostics.unit.ts",
        "scripts/browser/test-startup-diagnostics-ios.ts",
        "scripts/browser/test-startup-diagnostics-local.ts",
        "tests/ios/host-case-control.ts",
        "tests/ios/workspace-cleanup.unit.ts",
        "tests/ios/python-assets.ts",
        "tests/ios/python-assets.unit.ts",
        "tests/ios/python-bootstrap.ts",
        "tests/ios/python-bootstrap.unit.ts",
        "tests/ios/python-contract.ts",
        "tests/ios/python-evaluation.ts",
        "tests/ios/python-evaluation.unit.ts",
        "tests/ios/python-expect.ts",
        "tests/ios/python-expect.unit.ts",
        "tests/ios/python-measurement.ts",
        "tests/ios/python-measurement.unit.ts",
        "tests/ios/python-original.ts",
        "tests/ios/python-original.unit.ts",
        "tests/ios/python-wait.ts",
        "tests/ios/python-wait.unit.ts",
        "tests/ios/python-adapter.ts",
        "tests/ios/python-page.ts",
        "scripts/browser/test-python-local.ts",
        "scripts/browser/test-python-ios.ts",
        "tests/ios/python-page.unit.ts",
      ].map((file) => resolve(import.meta.dirname, "../..", file)),
    ),
  );
  assert.deepEqual(new Set(roots.bun), new Set(host.files));
  assert.equal(roots.dom.length + roots.bun.length, project.files.length);
  assert.deepEqual(new Set(roots.dom.concat(roots.bun)), new Set(project.files));
});

test("Python browser coverage consumes published family assets and remains blocking", () => {
  const workflowJobs = jobs();
  assert.equal(workflowJobs.python, undefined);
  const browser = object(workflowJobs.browser);
  assert.ok(Array.isArray(browser.needs) && !browser.needs.includes("python"));
  const prepare = commands(browser);
  assert.ok(prepare.indexOf("prepare:python:browser") < prepare.indexOf("npm run test:browser"));
  assert.doesNotMatch(prepare, /build:python|download-artifact.*python/);
  for (const engine of ["chromium", "firefox"])
    assert.equal(
      prepare.split(
        `bun scripts/browser/test-python-local.ts "$RUNNER_TEMP/python-host-${engine}.json" ${engine}`,
      ).length - 1,
      1,
      engine,
    );
  const preparation = readFileSync(new URL("../test-own-shell-python.ts", import.meta.url), "utf8");
  assert.match(preparation, /node_modules\/@waffle-os\/python\/assets/);
  assert.match(preparation, /@waffle-os\/runtime\/workers\/preview1/);
});

test("compatibility keeps frozen identity, diagnostics, echo and target baseline wiring", () => {
  const compat = object(jobs()["own-shell-observation"]);
  const env = object(compat.env);
  for (const [key, value] of Object.entries({
    BASH_COMPAT_MODE: "frozen",
    BASH_COMPAT_ENGINES: "own-shell",
    BASH_COMPAT_JOBS: 4,
    BASH_COMPAT_SKIP_BUILD: "1",
    BASH_COMPAT_RECORD: "0",
  }))
    assert.equal(env[key], value);
  const run = commands(compat);
  assert.equal(env.BASH_COMPAT_BASE_REF, undefined);
  assert.match(run, /node scripts\/scoreboard\/scoreboard-ci\.ts baseline BASH_COMPAT_BASE_REF/);
  assert.match(
    commands(jobs().quality),
    /node scripts\/scoreboard\/scoreboard-ci\.ts baseline LAYERS_BASE_REF/,
  );
  assert.doesNotMatch(
    readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
    /github\.event\.pull_request\.base\.sha/,
  );
  assert.match(run, /node --test scripts\/compat\/test-diagnose-compat.ts/);
  assert.match(
    run,
    /node scripts\/compat\/diagnose-compat.ts "\$\{\{ runner.temp \}\}\/own-shell-diagnostics" -- npm run compat:shell:prebuilt/,
  );
  assert.match(
    run,
    /fuzz:shell-echo:ci -- --waffle --shell "\$GITHUB_WORKSPACE\/\.build\/shell\/wasm32-wasip1\/release\/shell-runtime.wasm"/,
  );
  assert.match(
    run,
    /node scripts\/compat\/diagnose-compat.ts "\$\{\{ runner.temp \}\}\/echo-diagnostics" -- timeout --signal=TERM --kill-after=5s 5m npm run fuzz:shell-echo:ci/,
  );
  assert.ok(Array.isArray(compat.steps));
  const steps = compat.steps.map(object);
  const echo = steps.find((step) => step.name === "Observe bounded Waffle echo cases");
  assert.ok(echo);
  assert.equal(object(echo.env).BASH_WEB_WAFFLE_TRACE, "1");
  const upload = steps.find((step) => step.id === "current-upload");
  assert.ok(upload);
  assert.match(String(object(upload.with).path), /echo-diagnostics\//);
  const text = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.equal(text.match(/TMPDIR: \$\{\{ runner.temp \}\}/g)?.length, 3);
  const darwin = object(
    parse(
      readFileSync(new URL("../../.github/workflows/printf-darwin.yml", import.meta.url), "utf8"),
    ),
  );
  assert.ok(object(darwin.jobs)["printf-darwin"]);
  assert.match(commands(object(darwin.jobs)["printf-darwin"]), /en_US.UTF-8/);
});

function recipes(): Record<string, unknown> {
  return object(
    object(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")))
      .scripts,
  );
}

function expanded(command: string, ancestors: readonly string[] = []): string {
  return command.replace(/npm run ([\w:-]+)/g, (_, name: string) => {
    assert.ok(!ancestors.includes(name), `recursive npm recipe ${name}`);
    const recipe = recipes()[name];
    assert.equal(typeof recipe, "string", `missing npm recipe ${name}`);
    return expanded(String(recipe), ancestors.concat([name]));
  });
}

test("shell notices have exactly one native producer and a Cargo-free browser consumer", () => {
  const owners = Object.entries(jobs())
    .filter(([owner]) => owner !== "main-qualification")
    .flatMap(([owner, job]) =>
      Array.from(
        expanded(commands(job)).matchAll(/node scripts\/build\/notices\.ts/g),
        () => owner,
      ),
    );
  assert.deepEqual(owners, ["prepare"]);
  const browser = expanded(commands(jobs().browser));
  assert.equal(browser.match(/node scripts\/build\/browser-notices\.ts/g)?.length, 1);
  assert.match(browser, /node scripts\/ci\/ci-artifacts\.ts notices \.build\/ci-native/);
  assert.doesNotMatch(browser, /\b(cargo|rustup)\b|scripts\/build\/notices\.ts/);
  const native = expanded(commands(jobs().prepare));
  assert.ok(
    native.indexOf("node scripts/build/notices.ts") <
      native.indexOf("node scripts/ci/ci-artifacts.ts pack"),
  );
  assert.match(expanded("npm run build:browser:assets"), /node scripts\/build\/notices\.ts/);
  assert.equal(browser.match(/vite build/g)?.length, 1);
});

test("compatibility reuses the shared node build while standalone commands still build fresh", () => {
  const observation = expanded(commands(jobs()["own-shell-observation"]));
  assert.doesNotMatch(observation, /node scripts\/build-node-harness\.ts/);
  const frozenReplay =
    'BASH_COMPAT_MODE=frozen BASH_COMPAT_ENGINES=own-shell "${BASH_COMPAT_NODE:-node}" --max-old-space-size=128 scripts/compat/bash-compat.ts';
  assert.equal(observation.match(/scripts\/compat\/bash-compat\.ts/g)?.length, 1);
  assert.ok(observation.includes(frozenReplay));
  const run = commands(jobs()["own-shell-observation"]);
  assert.ok(
    run.indexOf("npm run fuzz:shell-echo:ci") < run.indexOf("npm run compat:shell:prebuilt"),
  );
  assert.equal(
    expanded("npm run compat:shell"),
    `node scripts/build-node-harness.ts && ${frozenReplay}`,
  );
  for (const name of ["test:shell:scoreboard", "compat:shell"])
    assert.equal(
      expanded(`npm run ${name}`).match(/node scripts\/build-node-harness\.ts/g)?.length,
      1,
    );
  assert.equal(
    expanded("npm run test:shell:scoreboard:prebuilt"),
    "node scripts/scoreboard/scoreboard-tests.ts",
  );
});

const mainArchive = ".github/scripts/use-main-ubuntu-archive.sh";

test("apt installs switch to the main Ubuntu archive first", () => {
  const browser = object(jobs().browser);
  assert.equal(browser["timeout-minutes"], 20);
  const install = commands(browser);
  assert.match(install, /npx playwright install --with-deps chromium firefox/);
  const rewrite = install.indexOf(`bash ${mainArchive}`);
  assert.ok(rewrite >= 0 && rewrite < install.indexOf("npx playwright install"));
  for (const job of Object.values(jobs())) {
    const run = commands(object(job));
    if (!run.includes("apt-get update")) continue;
    const rewriteAt = run.indexOf(`bash ${mainArchive}`);
    assert.ok(rewriteAt >= 0 && rewriteAt < run.indexOf("apt-get update"), run);
  }
});

test("the main-archive rewrite moves regional mirrors and keeps security and ports", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-apt-"));
  try {
    const apt = join(root, "etc/apt");
    mkdirSync(join(apt, "sources.list.d"), { recursive: true });
    const security = "https://security.ubuntu.com/ubuntu/\tpriority:3\n";
    writeFileSync(
      join(apt, "apt-mirrors.txt"),
      "http://us-east-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:1\n" +
        "http://azure.archive.ubuntu.com/ubuntu/\tpriority:2\n" +
        security,
    );
    writeFileSync(
      join(apt, "sources.list.d/ubuntu.sources"),
      "URIs: http://azure.archive.ubuntu.com/ubuntu/\nURIs: http://security.ubuntu.com/ubuntu/\n" +
        "URIs: http://ports.ubuntu.com/ubuntu-ports/\n",
    );
    const script = resolve(import.meta.dirname, "../..", mainArchive);
    const result = spawnSync("bash", [script, root], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "apt archive host: https://archive.ubuntu.com/ubuntu\n");
    assert.equal(
      readFileSync(join(apt, "apt-mirrors.txt"), "utf8"),
      "https://archive.ubuntu.com/ubuntu/\tpriority:1\n" +
        "https://archive.ubuntu.com/ubuntu/\tpriority:2\n" +
        security,
    );
    assert.equal(
      readFileSync(join(apt, "sources.list.d/ubuntu.sources"), "utf8"),
      "URIs: https://archive.ubuntu.com/ubuntu/\nURIs: http://security.ubuntu.com/ubuntu/\n" +
        "URIs: http://ports.ubuntu.com/ubuntu-ports/\n",
    );
    // Idempotent: a second run changes nothing.
    assert.equal(spawnSync("bash", [script, root]).status, 0);
    assert.match(readFileSync(join(apt, "apt-mirrors.txt"), "utf8"), /^https:\/\/archive\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-PR runs are isolated while PRs retain latest-head cancellation", () => {
  const workflow = object(
    parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")),
  );
  const concurrency = object(workflow.concurrency);
  assert.match(
    String(concurrency.group),
    /github\.event\.pull_request\.number \|\| github\.run_id/,
  );
  assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

test("raw publication and the blocking cheap fold have no dependency cycle or whole-run wait", () => {
  const workflowJobs = jobs();
  const raw = object(workflowJobs["own-shell-compatibility"]);
  const floor = object(workflowJobs["score-floor"]);
  assert.deepEqual(raw.needs, ["prepare", "own-shell-scoreboard", "own-shell-observation"]);
  assert.deepEqual(floor.needs, ["prepare", "own-shell-compatibility"]);
  assert.ok(!raw.env || !("BASH_COMPAT_RAW" in object(raw.env)));
  assert.equal(
    object(raw.outputs)["raw-artifact-id"],
    "${{ steps.raw-upload.outputs.artifact-id }}",
  );
  const download = artifactDownload(floor.steps);
  assert.equal(
    download["artifact-ids"],
    "${{ needs.own-shell-compatibility.outputs.raw-artifact-id }}",
  );
  assert.ok(Array.isArray(floor.steps));
  const names = floor.steps.map((step: unknown) => object(step).name);
  assert.ok(names.indexOf("Upload cumulative main floor") < names.indexOf("Enforce qualification"));
  assert.doesNotMatch(
    commands(floor),
    /bash-compat\.mjs|compat:shell|build:|run.*status.*completed/,
  );
  assert.match(commands(floor), /scoreboard-ci\.ts fold/);
  assert.match(commands(floor), /scoreboard-ci\.ts enforce/);
  const producer = readFileSync(new URL("../compat/bash-compat.ts", import.meta.url), "utf8");
  assert.match(producer, /BASH_COMPAT_RAW !== "1"/);
  assert.doesNotMatch(producer, /requireMembership: true/);
});

test("raw mode belongs only to observation, never scorer or lifecycle test environments", () => {
  const workflow = object(
    parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")),
  );
  assert.ok(!workflow.env || !("BASH_COMPAT_RAW" in object(workflow.env)));
  const workflowJobs = object(workflow.jobs);
  for (const [id, value] of Object.entries(workflowJobs)) {
    const job = object(value);
    assert.ok(!job.env || !("BASH_COMPAT_RAW" in object(job.env)), `${id} leaks raw mode`);
  }
  const raw = object(workflowJobs["own-shell-observation"]);
  assert.ok(Array.isArray(raw.steps));
  const owners = raw.steps
    .map(object)
    .filter((step) => step.env && "BASH_COMPAT_RAW" in object(step.env));
  assert.equal(owners.length, 1);
  assert.equal(owners[0].name, "Observe compatibility with the shared node build");
  assert.equal(object(owners[0].env).BASH_COMPAT_RAW, "1");
});

test("read tokens stay out of the replay environment and layer graphs are artifact-only", () => {
  for (const key of ["own-shell-compatibility", "own-shell-observation", "score-floor"]) {
    const job = object(jobs()[key]);
    assert.equal(object(job.permissions).actions, "read");
    assert.ok(!job.env || !("GH_TOKEN" in object(job.env)));
  }
  for (const key of ["own-shell-compatibility", "own-shell-observation"]) {
    const job = object(jobs()[key]);
    assert.ok(Array.isArray(job.steps));
    const tokens = job.steps
      .map(object)
      .filter((step) => step.env && "GH_TOKEN" in object(step.env));
    for (const step of tokens) {
      assert.equal(key, "own-shell-observation");
      assert.equal(step.name, "Bind qualification and resolve PR main floor");
    }
  }
  const layer = object(jobs().quality);
  assert.doesNotMatch(commands(layer), /--record/);
  assert.ok(Array.isArray(layer.steps));
  const check = layer.steps
    .map(object)
    .find((step) => typeof step.run === "string" && step.run.includes("npm run check:layers"));
  assert.ok(check);
  assert.equal(object(check.env).LAYERS_OUTPUT, "${{ runner.temp }}/engine-layers.json");
  const upload = layer.steps.map(object).find((step) => step.uses === "actions/upload-artifact@v4");
  assert.ok(upload);
  assert.equal(object(upload.with).path, object(check.env).LAYERS_OUTPUT);
  assert.equal(upload.if, "always()");
  assert.equal(object(upload.with)["retention-days"], 90);
});

test("browser consumes family package assets without Bash ripgrep staging", () => {
  const browser = commands(jobs().browser);
  assert.doesNotMatch(browser, /public\/programs\/rg|build:rg/);
  assert.match(browser, /npm run build:browser:assets:ci/);
});

test("Git consumer coverage has one blocking owner and prepared family assets", () => {
  const browser = commands(jobs().browser);
  assert.ok(
    browser.indexOf("npx playwright install") < browser.indexOf("npm run test:git:browser"),
  );
  assert.ok(
    browser.indexOf("npm run test:git:browser") <
      browser.indexOf("npm run build:browser:assets:ci"),
  );
  assert.doesNotMatch(
    browser,
    /test:find:browser|test:grep:usage|test:env:browser|test:installed-sed/,
  );
});

test("npm prepare is the only worker build and Git consumes the family backend", () => {
  const lifecycle = String(recipes().prepare);
  assert.equal(lifecycle, "npm run build:worker");
  const owners = Object.entries(jobs())
    .filter(([owner]) => owner !== "main-qualification")
    .flatMap(([owner, job]) =>
      Array.from(
        expanded(commands(job)).matchAll(/node scripts\/build\/build-worker\.ts/g),
        () => owner,
      ),
    );
  assert.deepEqual(owners, ["prepare"]);
  const driver = readFileSync(new URL("../browser/test-git-browser.ts", import.meta.url), "utf8");
  assert.doesNotMatch(driver, /buildGit|patchGitSource/);
  assert.match(driver, /@waffle-os\/git\/dist\/git-command\.js/);
  assert.match(driver, /external: true/);
});

test("exact-main dispatch explicitly requires its sole producer and skips every ordinary check", () => {
  const workflowJobs = jobs();
  const aggregate = object(workflowJobs.shell);
  const steps = aggregate.steps;
  assert.ok(Array.isArray(steps));
  const command = object(steps.map(object).find((step) => step.id === "verdict")).run;
  assert.ok(typeof command === "string");
  const expected = Object.fromEntries(
    Object.keys(workflowJobs)
      .filter((name) => name !== "shell")
      .map((name) => [name, { result: name === "main-qualification" ? "success" : "skipped" }]),
  );
  const evaluate = (results: typeof expected) =>
    spawnSync("bash", ["-euc", command], {
      env: {
        ...process.env,
        MAIN_SOURCE: "a".repeat(40),
        MAIN_QUALIFICATION: results["main-qualification"].result,
        RESULTS: JSON.stringify(results),
      },
    }).status;
  assert.equal(evaluate(expected), 0);
  for (const name of Object.keys(expected)) {
    for (const result of [
      "failure",
      "cancelled",
      name === "main-qualification" ? "skipped" : "success",
    ])
      assert.notEqual(evaluate({ ...expected, [name]: { result } }), 0);
  }
  for (const [name, entry] of Object.entries(workflowJobs)) {
    if (name === "shell" || name === "main-qualification") continue;
    assert.match(String(object(entry).if), /inputs\.main_source == ''/);
  }
  const main = object(workflowJobs["main-qualification"]);
  assert.equal(
    main.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.main_source != '' }}",
  );
  const run = commands(main);
  assert.ok(run.indexOf("main-dispatch.ts fold") > run.indexOf("main-dispatch.ts seal"));
  assert.ok(Array.isArray(main.steps));
  const entries = main.steps.map(object);
  const fold = entries.findIndex((step) => step.name === "Fold exact main floor");
  const upload = entries.findIndex((step) => step.name === "Upload exact main floor");
  assert.ok(fold >= 0 && fold < upload);
  assert.equal(entries[upload].if, undefined);
  assert.equal(entries[upload]["continue-on-error"], undefined);
  const measured = entries.find(
    (step) => step.uses === "actions/checkout@v4" && object(step.with).path === ".measured-main",
  );
  assert.ok(measured);
  assert.equal(object(measured.with).ref, "${{ inputs.main_source }}");
  assert.equal(object(measured.with)["persist-credentials"], false);
  for (const name of ["Build unchanged main source", "Observe unchanged main source"]) {
    const stage = entries.find((step) => step.name === name);
    assert.ok(stage);
    assert.equal(stage["working-directory"], ".measured-main");
    assert.ok(!stage.env || !("GH_TOKEN" in object(stage.env)));
  }
});

test("scoreboard and observation run independently using one shared node build", () => {
  const workflowJobs = jobs();
  const scoreboard = object(workflowJobs["own-shell-scoreboard"]);
  const observation = object(workflowJobs["own-shell-observation"]);
  const publisher = object(workflowJobs["own-shell-compatibility"]);
  assert.deepEqual(scoreboard.needs, ["prepare"]);
  assert.deepEqual(observation.needs, ["prepare"]);
  assert.deepEqual(publisher.needs, ["prepare", "own-shell-scoreboard", "own-shell-observation"]);
  for (const job of [scoreboard, observation]) {
    assert.equal(
      job.if,
      "${{ inputs.main_source == '' && needs.prepare.outputs.code == 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
      "docs-only skips and failed prerequisites must block through implicit success()",
    );
  }
  assert.equal(
    publisher.if,
    "${{ inputs.main_source == '' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
    "failed or skipped prerequisites must block publication through implicit success()",
  );
  for (const job of [scoreboard, observation, publisher]) {
    assert.ok(!("continue-on-error" in job));
    assert.ok(Array.isArray(job.steps));
    const checked = job.steps.map(object).filter((step) => typeof step.run === "string");
    assert.ok(checked.every((step) => !("if" in step) && !("continue-on-error" in step)));
  }
  const buildOwners = Object.entries(workflowJobs)
    .filter(([owner]) => owner !== "main-qualification")
    .flatMap(([owner, job]) =>
      Array.from(
        expanded(commands(job)).matchAll(/node scripts\/build-node-harness\.ts/g),
        () => owner,
      ),
    );
  assert.deepEqual(buildOwners, ["prepare"]);
  const prepare = commands(workflowJobs.prepare);
  assert.ok(prepare.indexOf("npm run build:worker") < prepare.indexOf("tar -I 'zstd -T0 -1' -cf"));
  assert.match(prepare, /tar -I 'zstd -T0 -1' -cf .* dist\/shell-worker\.js dist\/fs-worker\.js/);
  assert.ok(
    prepare.indexOf("npm run build:node-harness") < prepare.indexOf("tar -I 'zstd -T0 -1' -cf"),
  );
  assert.match(prepare, /tar -I 'zstd -T0 -1' -cf .* \.build\/node /);
  assert.equal(
    expanded(commands(scoreboard)).match(/node scripts\/scoreboard\/scoreboard-tests\.ts/g)?.length,
    1,
  );
  assert.doesNotMatch(expanded(commands(observation)), /scoreboard-tests\.ts/);
  assert.ok(Array.isArray(scoreboard.steps));
  for (const action of ["javascript", "native"])
    assert.equal(
      scoreboard.steps.map(object).filter((step) => step.uses === `./.github/actions/${action}`)
        .length,
      1,
    );
  assert.deepEqual(object(scoreboard.env), object(observation.env));
  const download = artifactDownload(publisher.steps);
  assert.equal(
    download["artifact-ids"],
    "${{ needs.own-shell-observation.outputs.current-artifact-id }}",
  );
  assert.equal(download.path, "${{ runner.temp }}");
  const current = object(observation.outputs);
  assert.equal(current["current-artifact-id"], "${{ steps.current-upload.outputs.artifact-id }}");
  assert.ok(Array.isArray(observation.steps));
  const upload = observation.steps.map(object).find((step) => step.id === "current-upload");
  assert.ok(upload);
  assert.equal(
    object(upload.with).name,
    "own-shell-current-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
  );
  assert.match(
    String(object(upload.with).path),
    /\$\{\{ runner.temp \}\}\/own-shell-current\.json/,
  );
  assert.match(String(object(upload.with).path), /\$\{\{ runner.temp \}\}\/scoreboard-input\.json/);
  const observe = commands(observation);
  assert.ok(observe.indexOf("scoreboard-ci.ts prepare") < observe.indexOf("diagnose-compat.ts"));
  assert.doesNotMatch(commands(publisher), /scoreboard-ci\.ts prepare/);
});

test("layer and split compatibility producers select immutable baselines after JavaScript restore", () => {
  for (const { id, variable, consumer } of [
    { id: "quality", variable: "LAYERS_BASE_REF", consumer: "npm run test:check-layers" },
    {
      id: "own-shell-scoreboard",
      variable: "BASH_COMPAT_BASE_REF",
      consumer: "npm run test:shell:scoreboard:prebuilt",
    },
    {
      id: "own-shell-observation",
      variable: "BASH_COMPAT_BASE_REF",
      consumer: "scoreboard-ci.ts prepare",
    },
  ]) {
    const job = object(jobs()[id]);
    assert.ok(!job.env || !(variable in object(job.env)));
    assert.ok(Array.isArray(job.steps));
    const steps = job.steps.map(object);
    const restore = steps.findIndex((step) => step.uses === "./.github/actions/javascript");
    const command = `node scripts/scoreboard/scoreboard-ci.ts baseline ${variable}`;
    const baseline = steps.findIndex((step) => step.run === command);
    assert.equal(steps.filter((step) => step.run === command).length, 1);
    assert.ok(restore >= 0 && restore < baseline, `${id} restores dependencies before selection`);
    assert.ok(!("if" in steps[baseline]) && !("continue-on-error" in steps[baseline]));
    const stage = steps.findIndex((step) => step.uses === "./.github/actions/native");
    if (stage >= 0) assert.ok(baseline < stage, `${id} selects before native staging`);
    const run = commands(job);
    assert.ok(run.indexOf(command) < run.indexOf(consumer), `${id} selects before consuming`);
  }
});
