// Shared runner for the arithmetic and readonly fuzzers. Their fixtures hash the entry script,
// this file and fuzz-shell-results.ts, so editing any of them refreshes those fixtures' identity.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isRecord, xorshift32, type Random } from "./fuzz-shell-results.ts";

type ProcessResult = {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: Buffer;
  stderr: Buffer;
};

type EncodedResult = {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdoutBase64: string;
  stderrBase64: string;
};

function fingerprint() {
  return createHash("sha256")
    .update(readFileSync(process.argv[1]))
    .update(readFileSync(new URL(import.meta.url)))
    .update(readFileSync(new URL("./fuzz-shell-results.ts", import.meta.url)))
    .digest("hex");
}

function run(bin: string, args: string[], timeout: number): ProcessResult {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C.UTF-8", LANG: "C.UTF-8" };
  for (const name of ["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "BASH_COMPAT", "POSIXLY_CORRECT"])
    delete env[name];
  const result = spawnSync(bin, args, { env, encoding: null, timeout, maxBuffer: 4 * 1024 * 1024 });
  return {
    status: result.status,
    signal: result.signal ?? null,
    timedOut:
      result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT",
    stdout: Buffer.from(result.stdout ?? ""),
    stderr: Buffer.from(result.stderr ?? result.error?.message ?? ""),
  };
}

const encode = (result: ProcessResult): EncodedResult => ({
  status: result.status,
  signal: result.signal,
  timedOut: result.timedOut,
  stdoutBase64: result.stdout.toString("base64"),
  stderrBase64: result.stderr.toString("base64"),
});

const decode = (result: EncodedResult): ProcessResult => ({
  ...result,
  stdout: Buffer.from(result.stdoutBase64, "base64"),
  stderr: Buffer.from(result.stderrBase64, "base64"),
});

function parseEncodedResult(value: unknown): EncodedResult {
  if (!isRecord(value)) throw new Error("invalid fixture process result");
  if (
    (typeof value.status !== "number" && value.status !== null) ||
    (typeof value.signal !== "string" && value.signal !== null) ||
    typeof value.timedOut !== "boolean" ||
    typeof value.stdoutBase64 !== "string" ||
    typeof value.stderrBase64 !== "string"
  )
    throw new Error("invalid fixture process result");
  return {
    status: value.status,
    signal: value.signal,
    timedOut: value.timedOut,
    stdoutBase64: value.stdoutBase64,
    stderrBase64: value.stderrBase64,
  };
}

export type ProcessCase = { id: string; script: string };
type RecordedCase<Case> = { case: Case; bash: EncodedResult };
type Fixture<Case> = {
  schema: number;
  sourceHash: string;
  seed: number;
  count: number;
  timeoutMs: number;
  bash: string;
  cases: RecordedCase<Case>[];
};
type ProcessOptions = {
  count: number;
  seed: number;
  timeout: number;
  replays: string[];
  shell?: string;
  output?: string;
  record?: string;
};
type Mismatch<Case> = Case & { bash: EncodedResult; ours: EncodedResult };
type Execution<Case> = {
  total: number;
  counts: { MATCH: number; UNSUPPORTED: number; MISMATCH: number };
  mismatches: Mismatch<Case>[];
  results: RecordedCase<Case>[];
};

/** One arithmetic-style differential fuzzer: Bash `-c` against the native shell-engine. */
export type ProcessFuzzerSpec<Case extends ProcessCase> = {
  /** Names the fixture and mismatch errors, the npm script and the queue label. */
  name: string;
  defaults: { count: number; seed: number };
  /** Error text before the path when the shell-engine binary is missing. */
  missingShell: string;
  generate(seed: number, count: number): Case[];
  /** Parses one recorded `{ case, bash }` entry's case, throwing this fuzzer's case error. */
  parseCase(entry: unknown): Case;
  /** Checks the fixture's count, timeout, oracle and seed against this run. */
  checkFixture(path: string, fixture: Fixture<Case>, options: ProcessOptions): void;
  /** Report fields between `counts` and `mismatches`, from each case's match outcome. */
  summarize?(cases: Case[], matched: boolean[]): Record<string, unknown>;
};

/**
 * The `fixed` cases followed by `count` cases `generated-<n>` built from one xorshift32 stream
 * seeded with `seed` (a zero seed starts at 1).
 */
export function seededCases<Case extends ProcessCase>(
  fixed: Case[],
  seed: number,
  count: number,
  make: (random: Random, index: number) => Omit<Case, "id">,
): Case[] {
  const random = xorshift32(seed, 1);
  const generated = Array.from({ length: count }, (_, index) => ({
    id: `generated-${index}`,
    ...make(random, index),
  }));
  return fixed.concat(generated as Case[]);
}

const root = resolve(import.meta.dirname, "..");
const queue = "/work/tmp/wave-heavy/run.sh";
const bashOracle = "GNU bash, version 5.3.15";

function optionsFor(args: string[], spec: ProcessFuzzerSpec<ProcessCase>): ProcessOptions {
  const { count, seed } = spec.defaults;
  const options: ProcessOptions = { count, seed, timeout: 2000, replays: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--queue-active") continue;
    if (arg === "--help") {
      console.log(
        `Usage: npm run fuzz:shell-${spec.name} -- [--count ${count}] [--seed ${seed}] [--shell PATH] [--record PATH] [--replay PATH ...] [--output PATH]`,
      );
      process.exit(0);
    }
    const [name, inline] = arg.split("=", 2);
    const value = inline ?? args[++index];
    if (value === undefined) throw new Error(`${name} needs a value`);
    if (name === "--count") options.count = Number(value);
    else if (name === "--seed") options.seed = Number(value) >>> 0;
    else if (name === "--timeout-ms") options.timeout = Number(value);
    else if (name === "--shell") options.shell = resolve(value);
    else if (name === "--output") options.output = resolve(value);
    else if (name === "--record") options.record = resolve(value);
    else if (name === "--replay") options.replays.push(resolve(value));
    else throw new Error(`unknown option ${name}`);
  }
  if (!Number.isSafeInteger(options.count) || options.count < 0) throw new Error("invalid count");
  if (!Number.isSafeInteger(options.timeout) || options.timeout < 1)
    throw new Error("invalid timeout");
  if (options.record && options.replays.length) throw new Error("record and replay are exclusive");
  return options;
}

/** True when both runs exited normally, in time, with the same status and stdout. */
const equal = (a: ProcessResult, b: ProcessResult) =>
  !a.timedOut &&
  !b.timedOut &&
  Number.isInteger(a.status) &&
  a.status === b.status &&
  a.signal === null &&
  b.signal === null &&
  a.stdout.equals(b.stdout);

function parseFixture<Case extends ProcessCase>(
  value: unknown,
  spec: ProcessFuzzerSpec<Case>,
): Fixture<Case> {
  if (!isRecord(value) || !Array.isArray(value.cases))
    throw new Error(`invalid ${spec.name} fixture`);
  if (
    typeof value.schema !== "number" ||
    typeof value.sourceHash !== "string" ||
    typeof value.seed !== "number" ||
    typeof value.count !== "number" ||
    typeof value.timeoutMs !== "number" ||
    typeof value.bash !== "string"
  )
    throw new Error(`invalid ${spec.name} fixture`);
  const cases = value.cases.map((entry: unknown) => ({
    case: spec.parseCase(entry),
    bash: parseEncodedResult(isRecord(entry) ? entry.bash : undefined),
  }));
  return {
    schema: value.schema,
    sourceHash: value.sourceHash,
    seed: value.seed,
    count: value.count,
    timeoutMs: value.timeoutMs,
    bash: value.bash,
    cases,
  };
}

function replay<Case extends ProcessCase>(
  path: string,
  options: ProcessOptions,
  shell: string,
  spec: ProcessFuzzerSpec<Case>,
) {
  const fixture = parseFixture(JSON.parse(readFileSync(path, "utf8")), spec);
  if (fixture.schema !== 1 || fixture.sourceHash !== fingerprint())
    throw new Error(`stale ${spec.name} fixture`);
  spec.checkFixture(path, fixture, options);
  const cases = spec.generate(fixture.seed, fixture.count);
  if (fixture.cases.length !== cases.length) throw new Error("fixture length differs");
  for (const [index, test] of cases.entries()) {
    if (JSON.stringify(test) !== JSON.stringify(fixture.cases[index].case))
      throw new Error(`fixture case differs at ${index}`);
  }
  return execute(
    cases,
    options,
    shell,
    spec,
    fixture.cases.map((entry) => decode(entry.bash)),
  );
}

function execute<Case extends ProcessCase>(
  cases: Case[],
  options: ProcessOptions,
  shell: string,
  spec: ProcessFuzzerSpec<Case>,
  oracle?: ProcessResult[],
): Execution<Case> {
  const results: RecordedCase<Case>[] = [];
  const mismatches: Mismatch<Case>[] = [];
  const matched = cases.map((test, index) => {
    const bash =
      oracle?.[index] ??
      run(
        process.env.BASH_BIN ?? "bash",
        ["--noprofile", "--norc", "-c", `set -f\n${test.script}`],
        options.timeout,
      );
    const ours = run(shell, ["-c", test.script], options.timeout);
    const same = equal(bash, ours);
    if (!same && mismatches.length < 40)
      mismatches.push({ ...test, bash: encode(bash), ours: encode(ours) });
    if (options.record) results.push({ case: test, bash: encode(bash) });
    return same;
  });
  const mismatchCount = matched.filter((same) => !same).length;
  return {
    total: cases.length,
    counts: { MATCH: cases.length - mismatchCount, UNSUPPORTED: 0, MISMATCH: mismatchCount },
    ...spec.summarize?.(cases, matched),
    mismatches,
    results,
  };
}

function record<Case>(path: string, options: ProcessOptions, bash: string, results: Case[]) {
  mkdirSync(dirname(path), { recursive: true });
  const fixture = {
    schema: 1,
    sourceHash: fingerprint(),
    seed: options.seed,
    count: options.count,
    timeoutMs: options.timeout,
    bash,
    cases: results,
  };
  writeFileSync(path, JSON.stringify(fixture, null, 2) + "\n");
}

/** Runs the fuzzer CLI: self-queue, then strict replays or a live (optionally recorded) run. */
export function runProcessFuzzer<Case extends ProcessCase>(spec: ProcessFuzzerSpec<Case>) {
  const options = optionsFor(process.argv.slice(2), spec);
  if (!process.argv.includes("--queue-active") && existsSync(queue)) {
    const child = spawnSync(
      "bash",
      [
        queue,
        "--class",
        "light",
        `brush-web-${spec.name}-fuzz`,
        "--",
        process.execPath,
        process.argv[1],
      ].concat(process.argv.slice(2), ["--queue-active"]),
      { cwd: root, stdio: "inherit", env: process.env },
    );
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
    return;
  }
  const shell =
    options.shell ??
    process.env.FUZZ_SHELL_BIN ??
    resolve(root, ".build/shell/release/shell-engine");
  if (!existsSync(shell)) throw new Error(`${spec.missingShell}${shell}`);
  let reports: (Execution<Case> & { path?: string; seed?: number; bash?: string })[];
  if (options.replays.length) {
    reports = options.replays.map((path) => ({ path, ...replay(path, options, shell, spec) }));
  } else {
    const bash = execFileSync(process.env.BASH_BIN ?? "bash", ["--version"], {
      encoding: "utf8",
    }).split("\n", 1)[0];
    if (!bash.startsWith(bashOracle)) throw new Error(`Bash 5.3.15 required, got ${bash}`);
    const result = execute(spec.generate(options.seed, options.count), options, shell, spec);
    reports = [{ seed: options.seed, bash, ...result }];
    if (options.record) {
      if (result.counts.MISMATCH)
        throw new Error(`cannot record ${result.counts.MISMATCH} ${spec.name} mismatches`);
      record(options.record, options, bash, result.results);
    }
  }
  const text =
    JSON.stringify(
      reports.map(({ results: _results, ...report }) => report),
      null,
      2,
    ) + "\n";
  if (options.output) writeFileSync(options.output, text);
  process.stdout.write(text);
  if (reports.some((report) => report.counts.MISMATCH)) process.exitCode = 1;
}
