// Shared plumbing for the GNU Bash differential fuzzers: fixture and result types, the
// process-result codec, and, for the seeded fuzzers (control flow, functions, job
// lifetime, PATH and printf), CLI options, the process-group runner, strict comparison,
// frozen fixture validation and the replay/record driver. Every fuzzer that imports this
// file includes it in its fixture source identity.
import { type ChildProcessByStdio, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drainGroup, killGroup } from "./shell-process-group.ts";

export type ReplayOptions = FuzzOptions & { replays: string[]; cwd?: string };
export type Classification = "MATCH" | "UNSUPPORTED" | "MISMATCH";
export type Counts = Record<Classification, number>;
export type BasicFixture<T, C> = {
  schema: number;
  sourceHash: string;
  seed: number;
  count: number;
  timeoutMs: number;
  bash: string;
  coverage: C;
  cases: RecordedCase<T>[];
};

export type RunOptions = { cwd?: string; timeoutMs: number; interrupted?: boolean };

export type FuzzOptions = {
  seed: number;
  count: number;
  timeoutMs: number;
  replays?: string[];
  cwd?: string;
  interrupted?: boolean;
  explicitSeed?: boolean;
  help?: boolean;
  selfControl?: boolean;
  shell?: string;
  record?: string;
  recordOracle?: string;
  output?: string;
};

type ProcessStatus = {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
};

export type ProcessResult = ProcessStatus & { stdout: Buffer; stderr: Buffer };
export type EncodedResult = ProcessStatus & { stdoutBase64: string; stderrBase64: string };
export type RecordedCase<T> = { case: T; bash: EncodedResult };
export type FuzzFixture<T> = {
  schema: number;
  sourceHash: string;
  sourceHashes: Record<string, string>;
  bash: string;
  oraclePath: string;
  environment: unknown;
  provenance: string;
  count: number;
  timeoutMs: number;
  seed: number;
  coverage: unknown;
  cases: RecordedCase<T>[];
};

export const encode = (result: ProcessResult): EncodedResult => ({
  status: result.status,
  signal: result.signal,
  timedOut: result.timedOut,
  error: result.error,
  stdoutBase64: result.stdout.toString("base64"),
  stderrBase64: result.stderr.toString("base64"),
});

export const decode = (result: EncodedResult): ProcessResult => ({
  ...result,
  stdout: Buffer.from(result.stdoutBase64, "base64"),
  stderr: Buffer.from(result.stderrBase64, "base64"),
});

export function matchesProcessResults(a: ProcessResult, b: ProcessResult): boolean {
  return (
    !a.timedOut &&
    !b.timedOut &&
    !a.error &&
    !b.error &&
    Number.isInteger(a.status) &&
    a.status === b.status &&
    a.signal === null &&
    b.signal === null &&
    a.stdout.equals(b.stdout)
  );
}

export function runSync(
  bin: string,
  script: string,
  options: { cwd?: string; timeoutMs: number },
  setF: boolean,
  outputLimit: number,
): ProcessResult {
  const result = spawnSync(bin, ["-c", setF ? `set -f\n${script}` : script], {
    cwd: options.cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: options.cwd,
      TMPDIR: options.cwd,
      LC_ALL: "C.UTF-8",
      LANG: "C.UTF-8",
    },
    input: Buffer.alloc(0),
    encoding: null,
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: outputLimit,
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    timedOut:
      result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT",
    error:
      result.error !== undefined && "code" in result.error && typeof result.error.code === "string"
        ? result.error.code
        : null,
    stdout: Buffer.from(result.stdout ?? ""),
    stderr: Buffer.from(result.stderr ?? result.error?.message ?? ""),
  };
}

export function parseEncodedResult(value: unknown, index: number): EncodedResult {
  if (!isRecord(value)) throw new Error("invalid fixture process result at " + index);
  if (
    (typeof value.status !== "number" && value.status !== null) ||
    (typeof value.signal !== "string" && value.signal !== null) ||
    typeof value.timedOut !== "boolean" ||
    (typeof value.error !== "string" && value.error !== null) ||
    typeof value.stdoutBase64 !== "string" ||
    typeof value.stderrBase64 !== "string"
  )
    throw new Error("invalid fixture process result at " + index);
  return {
    status: value.status,
    signal: value.signal,
    timedOut: value.timedOut,
    error: value.error,
    stdoutBase64: value.stdoutBase64,
    stderrBase64: value.stderrBase64,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseRecordedCases<T>(value: unknown, expected: readonly T[]): RecordedCase<T>[] {
  if (!Array.isArray(value) || value.length !== expected.length)
    throw new Error("fixture length differs");
  const rawCases: unknown[] = value;
  return expected.map((test, index) => {
    const entry: unknown = rawCases[index];
    if (!isRecord(entry) || JSON.stringify(entry.case) !== JSON.stringify(test))
      throw new Error("fixture case differs at " + index);
    return { case: test, bash: parseEncodedResult(entry.bash, index) };
  });
}

export function validateResultBytes(result: EncodedResult, limit: number, index: number) {
  let bytes = 0;
  for (const key of ["stdoutBase64", "stderrBase64"] as const) {
    const value = result[key];
    if (typeof value !== "string" || Buffer.from(value, "base64").toString("base64") !== value)
      throw new Error("invalid fixture bytes at " + index);
    bytes += Buffer.from(value, "base64").length;
  }
  if (bytes > limit) throw new Error("fixture output limit exceeded at " + index);
}

export const root = resolve(import.meta.dirname, "..");
export const bashBin = "/usr/bin/bash";
export const oracleVersion = /^GNU bash, version 5\.3\.15(?:\(|\s)/;
export const outputLimit = 64 * 1024;
/** `shell-<name>-seed-<seed>.json`, the filename every seeded fixture must carry. */
export const seededFilename = (name: string) => new RegExp(`shell-${name}-seed-(\\d+)\\.json$`);

/** Per-file sha256 of `sourceFiles` (paths relative to `scripts/`) and their combined digest. */
export function sourceIdentity(sourceFiles: readonly string[]) {
  const sourceHashes = (): Record<string, string> =>
    Object.fromEntries(
      sourceFiles.map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(new URL(name, import.meta.url)))
          .digest("hex"),
      ]),
    );
  const fingerprint = () =>
    createHash("sha256").update(JSON.stringify(sourceHashes())).digest("hex");
  return { sourceHashes, fingerprint };
}

/** The distinct `values`, sorted with the default comparator, for fixture coverage summaries. */
export function sortedUnique<T>(values: Iterable<T>): T[] {
  return Array.from(new Set(values)).toSorted();
}

/** Coverage of the families and `family/variant` pairs in a family/variant grammar. */
export function familyVariantCoverage(cases: readonly { family: string; variant: string }[]) {
  return {
    families: sortedUnique(cases.map((item) => item.family)),
    variants: sortedUnique(cases.map((item) => item.family + "/" + item.variant)),
  };
}

/** A seeded uint32 stream and a uniform pick over it. */
export type Random = { next(): number; pick<T>(items: ArrayLike<T>): T };

function randomFrom(step: () => number): Random {
  return {
    next: step,
    pick: (items) => items[step() % items.length],
  };
}

/** The linear congruential generator behind control flow and the sampled seeded grammars. */
export function lcg(seed: number): Random {
  let state = seed >>> 0;
  return randomFrom(() => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0));
}

/** Marsaglia xorshift32; `zeroState` replaces a zero seed, which would otherwise stay zero. */
export function xorshift32(seed: number, zeroState: number): Random {
  let state = seed >>> 0 || zeroState;
  return randomFrom(() => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>>= 0);
  });
}

/**
 * Draws `count` distinct tuple indices below `limit` in the order `lcg(seed)` selects them, after
 * checking that `seed` is a uint32 and `count` is within 0..limit.
 */
function sampleTuples(seed: number, count: number, limit: number): number[] {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("invalid uint32 seed");
  if (!Number.isSafeInteger(count) || count < 0 || count > limit)
    throw new Error(`invalid count (0..${limit})`);
  const random = lcg(seed);
  const available = Array.from({ length: limit }, (_, index) => index);
  return Array.from({ length: count }, () => {
    const selected = random.next() % available.length;
    const tuple = available[selected];
    available[selected] = available[available.length - 1];
    available.pop();
    return tuple;
  });
}

/**
 * The fixed `matrix` cases followed by `generated-<n>` cases for `count` tuples sampled without
 * replacement from `0..limit`; `spec` maps a tuple index to its case parameters.
 */
export function sampledCases<Spec, Case>(
  matrix: Case[],
  draw: { seed: number; count: number; limit: number },
  makeCase: (id: string, spec: Spec) => Case,
  spec: (tuple: number) => Spec,
): Case[] {
  const tuples = sampleTuples(draw.seed, draw.count, draw.limit);
  return matrix.concat(tuples.map((tuple, index) => makeCase("generated-" + index, spec(tuple))));
}

export function healthy(result: ProcessResult | EncodedResult): boolean {
  return (
    typeof result.status === "number" &&
    Number.isInteger(result.status) &&
    result.status >= 0 &&
    result.status <= 255 &&
    result.signal === null &&
    result.timedOut === false &&
    result.error === null
  );
}
export function matches(bash: ProcessResult, candidate: ProcessResult): boolean {
  return (
    healthy(bash) &&
    healthy(candidate) &&
    bash.status === candidate.status &&
    bash.stdout.equals(candidate.stdout)
  );
}

/**
 * Greedy first-improvement shrinking for the tree grammars. Each round tries the strictly
 * shorter reductions of the current best node in order and restarts from the first one that
 * `attempt` accepts. Stops when a round finds none or when `budget` attempts are spent.
 */
export function shrinkGreedy<Node, Best extends { test: { node: Node } }>(
  start: Best,
  budget: number,
  tree: { reductions(node: Node): Node[]; spelling(node: Node): string },
  attempt: (node: Node) => Best | undefined,
): Best & { attempts: number } {
  let best = start;
  let attempts = 0;
  for (;;) {
    let improved = false;
    for (const node of tree.reductions(best.test.node)) {
      if (tree.spelling(node).length >= tree.spelling(best.test.node).length) continue;
      if (++attempts > budget) return { ...best, attempts: attempts - 1 };
      const candidate = attempt(node);
      if (!candidate) continue;
      best = candidate;
      improved = true;
      break;
    }
    if (!improved) return { ...best, attempts };
  }
}

// Finite builtin grammars, plus cat in descriptor controls. Own every process
// group and give each observation a fresh cwd: candidate output files must never
// be supplied by an earlier oracle/candidate process, even during shrinking.
export const active = new Set<number>();
export async function run(
  bin: string,
  script: string,
  options: RunOptions,
): Promise<ProcessResult> {
  if (options.interrupted) throw new Error("interrupted");
  if (!options.cwd) throw new Error("process sandbox parent required");
  const sandbox = mkdtempSync(resolve(options.cwd, "process-"));
  const child = spawn(bin, ["-c", script], {
    cwd: sandbox,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: sandbox, TMPDIR: sandbox, LC_ALL: "C", LANG: "C" },
  });
  if (child.pid) active.add(child.pid);
  try {
    return await collectChild(child, options.timeoutMs);
  } finally {
    await drainGroup(child.pid);
    if (child.pid) active.delete(child.pid);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/**
 * Collects a detached child's stdout and stderr until it closes. The child's process group is
 * killed after `timeoutMs` (`ETIMEDOUT`) or once both streams exceed `outputLimit` (`ENOBUFS`);
 * a spawn failure is reported by its errno code. The caller drains the group afterwards.
 */
export async function collectChild(
  child: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs: number,
): Promise<ProcessResult> {
  const chunks: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
  let bytes = 0;
  let timedOut = false;
  let error: string | null = null;
  const stop = (reason: string) => {
    error ??= reason;
    killGroup(child.pid, "SIGKILL");
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop("ETIMEDOUT");
  }, timeoutMs);
  try {
    for (const name of ["stdout", "stderr"] as const)
      child[name].on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > outputLimit) stop("ENOBUFS");
        else chunks[name].push(chunk);
      });
    child.once("error", (failure: NodeJS.ErrnoException) => {
      error ??= failure.code ?? "SPAWN_ERROR";
    });
    const result = await childClosed(child);
    return {
      ...result,
      timedOut,
      error,
      stdout: Buffer.concat(chunks.stdout),
      stderr: Buffer.concat(chunks.stderr),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves with the child's exit status and signal once its streams close. */
function childClosed(
  child: ChildProcessByStdio<null, Readable, Readable>,
): Promise<{ status: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((done) =>
    child.once("close", (status, signal) => done({ status, signal: signal ?? null })),
  );
}

/** The path-valued flags every fuzzer CLI shares. */
export type PathFlags = { shell?: string; output?: string; record?: string; replays: string[] };

/**
 * Stores `--shell`, `--output`, `--record` or a repeatable `--replay` as an absolute path.
 * Returns false for any other flag name.
 */
export function readPathFlag(options: PathFlags, name: string, value: string): boolean {
  if (name === "--shell") options.shell = resolve(value);
  else if (name === "--output") options.output = resolve(value);
  else if (name === "--record") options.record = resolve(value);
  else if (name === "--replay") options.replays.push(resolve(value));
  else return false;
  return true;
}

/**
 * Reads the fuzzer flags into `options`. `--record-oracle` is accepted only when `recordOracle`
 * is set; `--help`/`-h` calls `onHelp`.
 */
function readFuzzArgs(
  args: readonly string[],
  options: ReplayOptions,
  flags: { recordOracle: boolean; onHelp(): void },
) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--queue-active") continue;
    if (arg === "--self-control") {
      options.selfControl = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      flags.onHelp();
      continue;
    }
    const split = arg.indexOf("=");
    const name = split < 0 ? arg : arg.slice(0, split);
    const value = split < 0 ? args[++index] : arg.slice(split + 1);
    if (!value || value.startsWith("--")) throw new Error(name + " needs a value");
    if (name === "--seed") {
      options.seed = Number(value);
      options.explicitSeed = true;
    } else if (name === "--count") options.count = Number(value);
    else if (name === "--timeout-ms") options.timeoutMs = Number(value);
    else if (name === "--record-oracle" && flags.recordOracle)
      options.recordOracle = resolve(value);
    else if (!readPathFlag(options, name, value)) throw new Error("unknown option " + name);
  }
}

/** Parses the shared fuzzer CLI, starting from a fuzzer's default count and timeout. */
export function sharedOptions(
  args: readonly string[],
  defaults: { count: number; timeoutMs: number },
): ReplayOptions {
  const options: ReplayOptions = {
    seed: 1,
    count: defaults.count,
    timeoutMs: defaults.timeoutMs,
    replays: [],
  };
  readFuzzArgs(args, options, {
    recordOracle: true,
    onHelp: () => {
      options.help = true;
    },
  });
  validateOptions(options);
  return options;
}

/**
 * Parses the brace and substitution-boundary CLI: no oracle-only recording, unbounded count and
 * timeout, and `--help` prints `usage` and exits.
 */
export function boundaryOptions(args: readonly string[], count: number, usage: string) {
  const options: ReplayOptions = { count, seed: 1, timeoutMs: 2000, replays: [] };
  readFuzzArgs(args, options, {
    recordOracle: false,
    onHelp: () => {
      console.log(usage);
      process.exit(0);
    },
  });
  if (!Number.isSafeInteger(options.count) || options.count < 0) throw new Error("invalid count");
  if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff)
    throw new Error("invalid uint32 seed");
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
    throw new Error("invalid timeout");
  if (options.record && (options.replays.length || options.selfControl))
    throw new Error("record cannot be combined with replay or Bash self-control");
  if (options.selfControl && options.shell) throw new Error("self-control cannot select a shell");
  return options;
}

function validateOptions(options: FuzzOptions) {
  if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff)
    throw new Error("invalid uint32 seed");
  if (!Number.isSafeInteger(options.count) || options.count < 0 || options.count > 10000)
    throw new Error("invalid count (0..10000)");
  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 30000
  )
    throw new Error("invalid timeout (1..30000)");
  if (
    Number(Boolean(options.record)) +
      Number(Boolean(options.recordOracle)) +
      Number(Boolean(options.replays?.length)) +
      Number(Boolean(options.selfControl)) >
    1
  )
    throw new Error("record, record-oracle, replay and self-control are exclusive");
  if ((options.recordOracle || options.selfControl) && options.shell)
    throw new Error("oracle-only/self-control cannot select a shell");
}

/**
 * Rejects a frozen fixture recorded with a different count or timeout than this run, or with a
 * seed that is not a uint32 or differs from an explicitly requested --seed.
 */
export function assertFixtureRun(
  fixture: { seed: number; count: number; timeoutMs: number },
  options: FuzzOptions,
) {
  if (fixture.count !== options.count || fixture.timeoutMs !== options.timeoutMs)
    throw new Error("fixture count/timeout differs");
  if (
    !Number.isInteger(fixture.seed) ||
    fixture.seed < 0 ||
    fixture.seed > 0xffffffff ||
    (options.explicitSeed && fixture.seed !== options.seed)
  )
    throw new Error("fixture seed differs");
}

/** Parses and validates every --replay fixture before any candidate process starts. */
export function loadReplays<F, Case>(
  options: ReplayOptions,
  parse: (path: string, value: unknown, options: FuzzOptions) => F,
  validate: (path: string, fixture: F, options: FuzzOptions) => Case[],
) {
  return options.replays.map((path) => {
    const fixture = parse(path, JSON.parse(readFileSync(path, "utf8")), options);
    return { path, fixture, cases: validate(path, fixture, options) };
  });
}

/** What a frozen fixture must match beyond its recorded cases; every rule is explicit. */
export type FrozenFixtureSchema<Case> = {
  /** Fuzzer name in the stale-identity diagnostic. */
  name: string;
  sourceHash: string;
  /** Per-file source hashes; omitted for fuzzers whose fixtures record `sourceHash` only. */
  sourceHashes?: Record<string, string>;
  oracle: {
    /** Also require the recorded oracle path to be /usr/bin/bash. */
    path: boolean;
    /** Further recorded oracle fields that must equal these values exactly. */
    fields: Record<string, unknown>;
    message: string;
  };
  /** Require `oracle-only` or `candidate-verified` provenance. */
  provenance: boolean;
  /** Seed embedded in the fixture filename; `required` rejects a path without one. */
  filename: { pattern: RegExp; required: boolean };
  /** Decoded output limit, for stdout plus stderr or for each stream on its own. */
  output: { limit: number; perStream: boolean };
  generateCases(seed: number, count: number): Case[];
  coverage(cases: Case[]): unknown;
};

type FrozenFixture<Case> = Pick<
  FuzzFixture<Case>,
  "schema" | "sourceHash" | "bash" | "coverage"
> & {
  sourceHashes?: unknown;
  oraclePath?: unknown;
  provenance?: unknown;
  seed: number;
  count: number;
  timeoutMs: number;
  cases: RecordedCase<Case>[];
  [field: string]: unknown;
};

/**
 * Rejects a fixture unless its schema, source identity, oracle, provenance, count, timeout,
 * seed, filename, coverage and every regenerated case match, and every recorded Bash
 * observation is healthy, canonical base64 and within the output limit. Returns the cases.
 */
export function validateFrozenFixture<Case>(
  path: string,
  fixture: FrozenFixture<Case>,
  options: FuzzOptions,
  schema: FrozenFixtureSchema<Case>,
): Case[] {
  if (
    fixture.schema !== 1 ||
    fixture.sourceHash !== schema.sourceHash ||
    (schema.sourceHashes !== undefined &&
      JSON.stringify(fixture.sourceHashes) !== JSON.stringify(schema.sourceHashes))
  )
    throw new Error(`stale ${schema.name} fixture hash/schema`);
  if (
    !oracleVersion.test(fixture.bash ?? "") ||
    (schema.oracle.path && fixture.oraclePath !== bashBin) ||
    Object.entries(schema.oracle.fields).some(
      ([field, value]) => JSON.stringify(fixture[field]) !== JSON.stringify(value),
    )
  )
    throw new Error(schema.oracle.message);
  if (
    schema.provenance &&
    !["oracle-only", "candidate-verified"].includes(fixture.provenance as string)
  )
    throw new Error("fixture provenance differs");
  assertFixtureRun(fixture, options);
  const filenameSeed = schema.filename.pattern.exec(path);
  if (
    (schema.filename.required && !filenameSeed) ||
    (filenameSeed && Number(filenameSeed[1]) !== fixture.seed)
  )
    throw new Error("fixture filename seed differs");
  const cases = schema.generateCases(fixture.seed, fixture.count);
  if (JSON.stringify(fixture.coverage) !== JSON.stringify(schema.coverage(cases)))
    throw new Error("fixture coverage differs");
  if (!Array.isArray(fixture.cases) || fixture.cases.length !== cases.length)
    throw new Error("fixture length differs");
  for (const [index, item] of cases.entries()) {
    const entry = fixture.cases[index];
    if (JSON.stringify(entry?.case) !== JSON.stringify(item))
      throw new Error("fixture case differs at " + index);
    if (!entry?.bash || !healthy(entry.bash))
      throw new Error("invalid fixture process result at " + index);
    if (schema.output.perStream) validateStreamBytes(entry.bash, schema.output.limit, index);
    else validateResultBytes(entry.bash, schema.output.limit, index);
  }
  return cases;
}

function validateStreamBytes(result: EncodedResult, limit: number, index: number) {
  for (const key of ["stdoutBase64", "stderrBase64"] as const)
    if (
      typeof result[key] !== "string" ||
      Buffer.from(result[key], "base64").toString("base64") !== result[key] ||
      Buffer.from(result[key], "base64").length > limit
    )
      throw new Error("invalid fixture bytes at " + index);
}

/**
 * Type-checks a raw fixture (`invalid <name> fixture`), regenerates its coverage and cases,
 * parses every recorded Bash observation, then validates the result.
 */
export function parseFrozenFixture<Case, F extends FrozenFixture<Case>>(
  path: string,
  value: unknown,
  options: FuzzOptions,
  schema: {
    name: string;
    /** Type checks for the fuzzer's own oracle fields. */
    valid?(value: Record<string, unknown>): boolean;
    /** The fuzzer's own oracle fields, read after the cases parse. */
    fields?(value: Record<string, unknown>): Partial<F>;
    generateCases(seed: number, count: number): Case[];
    coverage(cases: Case[]): unknown;
    validate(path: string, fixture: F, options: FuzzOptions): unknown;
  },
): F {
  if (!isRecord(value) || !Array.isArray(value.cases))
    throw new Error(`invalid ${schema.name} fixture`);
  if (
    typeof value.schema !== "number" ||
    typeof value.sourceHash !== "string" ||
    typeof value.seed !== "number" ||
    typeof value.count !== "number" ||
    typeof value.timeoutMs !== "number" ||
    typeof value.bash !== "string" ||
    schema.valid?.(value) === false
  )
    throw new Error(`invalid ${schema.name} fixture`);
  const rawCases: unknown[] = value.cases;
  const generated = schema.generateCases(value.seed, value.count);
  const generatedCoverage = schema.coverage(generated);
  if (JSON.stringify(value.coverage) !== JSON.stringify(generatedCoverage))
    throw new Error("fixture coverage differs");
  const cases = parseRecordedCases(rawCases, generated);
  const fixture = {
    schema: value.schema,
    sourceHash: value.sourceHash,
    seed: value.seed,
    count: value.count,
    timeoutMs: value.timeoutMs,
    bash: value.bash,
    ...schema.fields?.(value),
    coverage: generatedCoverage,
    cases,
  } as F;
  schema.validate(path, fixture, options);
  return fixture;
}

type Runner = (bin: string, script: string, options: RunOptions) => Promise<ProcessResult>;
type Outcome = "MATCH" | "MISMATCH";
type StrictCase = { id: string; family: string; script: string };

/**
 * Observes Bash (or decodes the recorded observation) and the candidate for every case and
 * compares them strictly. Refuses any unhealthy oracle observation, keeps the oracle result
 * of every case when recording, and returns at most 24 encoded mismatches.
 */
export async function executeStrict<T extends StrictCase>(
  runner: Runner,
  cases: readonly T[],
  options: Pick<FuzzOptions, "cwd" | "timeoutMs" | "interrupted" | "record" | "recordOracle">,
  shell: string,
  recorded?: readonly Pick<RecordedCase<T>, "bash">[],
) {
  const counts = { MATCH: 0, MISMATCH: 0 };
  const byFamily: Record<string, Record<Outcome, number>> = {};
  const mismatches: { case: T; bash: EncodedResult; candidate: EncodedResult }[] = [];
  const results: RecordedCase<T>[] = [];
  for (const [index, item] of cases.entries()) {
    if (options.interrupted) throw new Error("interrupted");
    const bash = recorded
      ? decode(recorded[index].bash)
      : await runner(bashBin, item.script, options);
    if (!healthy(bash))
      throw new Error("unrecordable oracle: " + item.id + " " + JSON.stringify(encode(bash)));
    if (options.record || options.recordOracle) results.push({ case: item, bash: encode(bash) });
    if (options.recordOracle) continue;
    const candidate = await runner(shell, item.script, options);
    const outcome: Outcome = matches(bash, candidate) ? "MATCH" : "MISMATCH";
    counts[outcome]++;
    (byFamily[item.family] ??= { MATCH: 0, MISMATCH: 0 })[outcome]++;
    if (outcome === "MISMATCH" && mismatches.length < 24)
      mismatches.push({ case: item, bash: encode(bash), candidate: encode(candidate) });
  }
  return { total: cases.length, counts, byFamily, mismatches, results };
}

/**
 * Re-runs this process inside `runner` (the queue command up to and including the script
 * path) unless it already runs there, then exits with the queued run's status.
 */
export function selfQueue(runner: readonly string[] | undefined) {
  if (process.argv.includes("--queue-active") || !runner) return;
  const child = spawnSync(
    runner[0],
    runner.slice(1).concat(process.argv.slice(2), ["--queue-active"]),
    { cwd: root, stdio: "inherit", env: process.env },
  );
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

/** The candidate shell: Bash itself for self-control, else --shell, FUZZ_SHELL_BIN or the default build. */
export function candidateShell(
  options: FuzzOptions,
  messages: { missing: string; recordBash: string },
  bash = bashBin,
) {
  const shell = options.selfControl
    ? bash
    : (options.shell ??
      process.env.FUZZ_SHELL_BIN ??
      resolve(root, ".build/shell/release/shell-engine"));
  if (!options.recordOracle && !existsSync(shell)) throw new Error(messages.missing + shell);
  if (options.record && realpathSync(shell) === realpathSync(bash))
    throw new Error(messages.recordBash);
  return shell;
}

/** The first line of `bash --version`; refuses anything but GNU Bash 5.3.15. */
export function oracleBash(options: FuzzOptions, bin = bashBin) {
  const bash = execFileSync(bin, ["--version"], {
    encoding: "utf8",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
    timeout: options.timeoutMs,
    maxBuffer: outputLimit,
  }).split("\n", 1)[0];
  if (!oracleVersion.test(bash)) throw new Error("Bash 5.3.15 required, got " + bash);
  return bash;
}

/** Validates `fixture` as if replaying it from `path`, then writes it there. */
export function writeFixture<F>(
  path: string,
  fixture: F,
  validate: (path: string, fixture: F) => unknown,
) {
  validate(path, fixture);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(fixture, null, 2) + "\n");
}

/** Prints the run report and saves it to --output when requested. */
export function writeReport(options: FuzzOptions, report: unknown) {
  const text = JSON.stringify(report, null, 2) + "\n";
  if (options.output) {
    mkdirSync(dirname(options.output), { recursive: true });
    writeFileSync(options.output, text);
  }
  process.stdout.write(text);
}

export function reportMode(options: FuzzOptions) {
  if (options.replays?.length) return "replay";
  if (options.recordOracle) return "oracle-only";
  if (options.selfControl) return "bash-self-control";
  return "live";
}

/** Runs `main` when `moduleUrl` is the process entry script, reporting failures on stderr. */
export function runIfMain(moduleUrl: string, main: () => Promise<void>) {
  if (!process.argv[1] || moduleUrl !== pathToFileURL(resolve(process.argv[1])).href) return;
  main().catch((error) => {
    console.error(error.stack ?? error);
    process.exitCode = 1;
  });
}

/** A builtin-only seeded fuzzer whose fixtures record per-file source hashes and an environment. */
export type SeededFuzzerSpec<Case extends StrictCase> = {
  /** Used in diagnostics, queue labels, scratch names and `shell-<name>-seed-<seed>.json`. */
  name: string;
  /** The fuzzer's own file in `scripts/`; hashed with this file and the process-group helper. */
  source: string;
  usage: string;
  defaultCount: number;
  defaultTimeoutMs: number;
  maxGeneratedCount: number;
  environment: unknown;
  generateCases(seed: number, count: number): Case[];
  coverage(cases: Case[]): unknown;
  /** Heavy-job queue to re-run under, when installed; `coreLimit` wraps the run in `ulimit -c 0`. */
  queue(): { command: readonly string[]; coreLimit: boolean } | undefined;
  /** Defaults to the shared process-group runner. */
  run?: Runner;
  /** Defaults to the parsed JSON as is; validation runs either way. */
  parseFixture?(path: string, value: unknown, options: FuzzOptions): FuzzFixture<Case>;
  /** Defaults to FUZZ_JOB_SCRATCH, RUNNER_TEMP or /work/tmp. */
  scratchParent?(): string;
  /** Defaults to `bash-web-<name>-run-`. */
  scratchPrefix?: string;
  /** Defaults to recursive removal once every observation has drained. */
  removeScratch?(scratch: string): void;
};

/** Builds a seeded fuzzer's identity, CLI options, fixture validation, execution and CLI driver. */
export function seededFuzzer<Case extends StrictCase>(spec: SeededFuzzerSpec<Case>) {
  const sourceFiles = [spec.source, "fuzz-shell-results.ts", "shell-process-group.ts"];
  const { sourceHashes, fingerprint } = sourceIdentity(sourceFiles);
  const runner = spec.run ?? run;
  const parseFixture = spec.parseFixture ?? ((_path, value) => value as FuzzFixture<Case>);

  function optionsFor(args: readonly string[]) {
    const options = sharedOptions(args, {
      count: spec.defaultCount,
      timeoutMs: spec.defaultTimeoutMs,
    });
    if (options.count > spec.maxGeneratedCount)
      throw new Error(`invalid count (0..${spec.maxGeneratedCount})`);
    return options;
  }
  function validateFixture(path: string, fixture: FuzzFixture<Case>, options: FuzzOptions) {
    return validateFrozenFixture(path, fixture, options, {
      name: spec.name,
      sourceHash: fingerprint(),
      sourceHashes: sourceHashes(),
      oracle: {
        path: true,
        fields: { environment: spec.environment },
        message: "fixture oracle/environment differs",
      },
      provenance: true,
      filename: { pattern: seededFilename(spec.name), required: true },
      output: { limit: outputLimit, perStream: false },
      generateCases: spec.generateCases,
      coverage: spec.coverage,
    });
  }
  function execute<T extends StrictCase>(
    cases: readonly T[],
    options: Pick<FuzzOptions, "cwd" | "timeoutMs" | "interrupted" | "record" | "recordOracle">,
    shell: string,
    recorded?: readonly Pick<RecordedCase<T>, "bash">[],
  ) {
    return executeStrict(runner, cases, options, shell, recorded);
  }
  function queueCommand() {
    const queue = spec.queue();
    if (!queue) return undefined;
    const sourcePath = fileURLToPath(new URL(spec.source, import.meta.url));
    const coreLimit = queue.coreLimit
      ? [bashBin, "-c", 'ulimit -c 0; exec "$@"', `${spec.name}-fuzz`]
      : [];
    return queue.command.concat(
      ["--class", "light", `bash-web-${spec.name}-fuzz`, "--"],
      coreLimit,
      [process.execPath, sourcePath],
    );
  }

  /** CLI driver: help, queueing, replay, live runs and recording. */
  async function main() {
    const options = optionsFor(process.argv.slice(2));
    if (options.help) {
      console.log(spec.usage);
      return;
    }
    selfQueue(queueCommand());
    const shell = candidateShell(options, {
      missing: "pass an existing native --shell PATH: ",
      recordBash: "cannot candidate-verify against Bash itself; use --record-oracle",
    });
    const parent =
      spec.scratchParent?.() ??
      process.env.FUZZ_JOB_SCRATCH ??
      process.env.RUNNER_TEMP ??
      "/work/tmp";
    mkdirSync(parent, { recursive: true });
    const scratch = mkdtempSync(
      resolve(parent, spec.scratchPrefix ?? `bash-web-${spec.name}-run-`),
    );
    options.cwd = scratch;
    // The runner owns each process group through close and drain, with a finite
    // timeout. A signal stops new observations; await in-flight teardown before rm.
    const onSignal = () => {
      options.interrupted = true;
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const reports: ({ path?: string; seed: number; bash?: string } & Awaited<
        ReturnType<typeof execute<Case>>
      >)[] = [];
      if (options.replays.length) {
        for (const { path, fixture, cases } of loadReplays(options, parseFixture, validateFixture))
          reports.push({
            path,
            seed: fixture.seed,
            ...(await execute(cases, options, shell, fixture.cases)),
          });
      } else {
        const bash = oracleBash(options);
        const cases = spec.generateCases(options.seed, options.count);
        const result = await execute(cases, options, shell);
        reports.push({ seed: options.seed, bash, ...result });
        const recordPath = options.record ?? options.recordOracle;
        if (recordPath && result.counts.MISMATCH)
          throw new Error("refusing candidate-verified recording with differences");
        if (recordPath)
          writeFixture(
            recordPath,
            {
              schema: 1,
              sourceHash: fingerprint(),
              sourceHashes: sourceHashes(),
              seed: options.seed,
              count: options.count,
              timeoutMs: options.timeoutMs,
              bash,
              oraclePath: bashBin,
              environment: spec.environment,
              provenance: options.recordOracle ? "oracle-only" : "candidate-verified",
              coverage: spec.coverage(cases),
              cases: result.results,
            },
            (path, fixture) => validateFixture(path, fixture, options),
          );
      }
      writeReport(options, {
        schema: 1,
        sourceHash: fingerprint(),
        environment: spec.environment,
        mode: reportMode(options),
        shell: options.recordOracle ? null : shell,
        reports: reports.map(({ results: _results, ...report }) => report),
      });
      if (options.interrupted) process.exitCode = 130;
      else if (reports.some((report) => report.counts.MISMATCH)) process.exitCode = 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      (spec.removeScratch ?? ((dir) => rmSync(dir, { recursive: true, force: true })))(scratch);
    }
  }

  return { sourceFiles, sourceHashes, fingerprint, optionsFor, validateFixture, execute, main };
}

/** Wave-heavy light queue, when installed on this host. */
export const waveQueue = "/work/tmp/wave-heavy/run.sh";

/** The wave-heavy light-queue command for `script` under `label`, when the queue exists. */
export function waveQueueCommand(shell: string, label: string, script: string) {
  if (!existsSync(waveQueue)) return undefined;
  return [shell, waveQueue, "--class", "light", label, "--", process.execPath, script];
}

/**
 * Validates a brace or substitution-boundary fixture: these record `sourceHash` and the Bash
 * version only, take the seed from any `seed-N.json` filename, and bound each output stream.
 */
export function validateBoundaryFixture<Case>(
  path: string,
  fixture: BasicFixture<Case, unknown>,
  options: FuzzOptions,
  schema: Pick<FrozenFixtureSchema<Case>, "name" | "sourceHash" | "generateCases" | "coverage"> & {
    outputLimit: number;
  },
) {
  return validateFrozenFixture(path, fixture, options, {
    name: schema.name,
    sourceHash: schema.sourceHash,
    oracle: { path: false, fields: {}, message: "fixture Bash version differs" },
    provenance: false,
    filename: { pattern: /seed-(\d+)\.json$/, required: false },
    output: { limit: schema.outputLimit, perStream: true },
    generateCases: schema.generateCases,
    coverage: schema.coverage,
  });
}

type BoundaryExecution<Case> = { counts: { MISMATCH: number }; results: RecordedCase<Case>[] };

/** A brace or substitution-boundary fuzzer: one Bash oracle, synchronous runs, sourceHash only. */
export type BoundaryFuzzerSpec<Case, E extends BoundaryExecution<Case>> = {
  queueLabel: string;
  sourcePath: string;
  bashBin: string;
  scratchParent: string;
  scratchPrefix: string;
  fingerprint(): string;
  parseFixture(path: string, value: unknown, options: FuzzOptions): BasicFixture<Case, unknown>;
  validateFixture(path: string, fixture: BasicFixture<Case, unknown>, options: FuzzOptions): Case[];
  generateCases(seed: number, count: number): Case[];
  coverage(cases: Case[]): unknown;
  /** Runs Bash (or decodes `recorded`) and the candidate for every case. */
  execute(cases: Case[], shell: string, bash: string | null, recorded?: RecordedCase<Case>[]): E;
  /** Whether a clean --record run writes its fixture; may throw to refuse loudly instead. */
  recordable(execution: E): boolean;
  /** Writes the run report for these per-fixture or live reports. */
  report(reports: (E & { path?: string; seed: number; bash?: string })[], shell: string): void;
};

/** CLI driver for the brace and substitution-boundary fuzzers: queue, replay, live and record. */
export function runBoundaryFuzzer<Case, E extends BoundaryExecution<Case>>(
  options: ReplayOptions,
  spec: BoundaryFuzzerSpec<Case, E>,
) {
  selfQueue(waveQueueCommand("bash", spec.queueLabel, spec.sourcePath));
  const shell = candidateShell(
    options,
    {
      missing: "Pass an existing native --shell PATH; no automatic builds: ",
      recordBash: "cannot record against Bash itself",
    },
    spec.bashBin,
  );
  // Own only this per-run directory. Never touch other lanes' binaries/scratch.
  runInScratch(spec.scratchParent, spec.scratchPrefix, options, () => {
    let reports: (E & { path?: string; seed: number; bash?: string })[];
    if (options.replays.length) {
      // Validate every fixture before running any candidate case.
      reports = loadReplays(options, spec.parseFixture, spec.validateFixture).map(
        ({ path, fixture, cases }) => ({
          path,
          seed: fixture.seed,
          ...spec.execute(cases, shell, null, fixture.cases),
        }),
      );
    } else {
      const bash = oracleBash(options, spec.bashBin);
      const cases = spec.generateCases(options.seed, options.count);
      const result = spec.execute(cases, shell, spec.bashBin);
      reports = [{ seed: options.seed, bash, ...result }];
      if (options.record && spec.recordable(result))
        writeFixture(
          options.record,
          {
            schema: 1,
            sourceHash: spec.fingerprint(),
            seed: options.seed,
            count: options.count,
            timeoutMs: options.timeoutMs,
            bash,
            coverage: spec.coverage(cases),
            cases: result.results,
          },
          (path, fixture) => spec.validateFixture(path, fixture, options),
        );
    }
    spec.report(reports, shell);
    if (reports.some((item) => item.counts.MISMATCH)) process.exitCode = 1;
  });
}

/**
 * Runs `body` with `options.cwd` set to a private directory under `parent`, removing it
 * afterwards; SIGINT or SIGTERM removes it and exits 130.
 */
export function runInScratch(
  parent: string,
  prefix: string,
  options: ReplayOptions,
  body: () => void,
) {
  mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(resolve(parent, prefix));
  options.cwd = scratch;
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  const interrupted = () => {
    cleanup();
    process.exit(130);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    body();
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
    cleanup();
  }
}
