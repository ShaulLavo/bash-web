import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FuzzOptions, ProcessResult } from "../../fuzz-shell-results.ts";

export function assertFuzzSourceIdentity(
  source: {
    sourceFiles: readonly string[];
    sourceHashes(): Record<string, string>;
    fingerprint(): string;
  },
  generator: string,
): void {
  const files = [generator, "fuzz-shell-results.ts", "shell-process-group.ts"];
  const hashes = source.sourceHashes();
  assert.deepEqual(source.sourceFiles, files);
  assert.deepEqual(Object.keys(hashes), files);
  for (const name of files) {
    const bytes = readFileSync(new URL(`../../${name}`, import.meta.url));
    assert.equal(hashes[name], createHash("sha256").update(bytes).digest("hex"));
  }
  assert.equal(
    source.fingerprint(),
    createHash("sha256").update(JSON.stringify(hashes)).digest("hex"),
  );
}

type SeededIdentity = {
  schema: number;
  sourceHash: string;
  sourceHashes: Record<string, string>;
  bash: string;
  oraclePath: string;
};

/**
 * Fixture mutations every seeded fuzzer must reject: schema, aggregate hash, each recorded source
 * digest, Bash version and oracle path. Digest keys come from the fuzzer's own `sourceFiles`, and
 * each digest mutation fails the test when the fixture has no digest under that name, so it can
 * never miss its key by adding a new one.
 */
export function seededIdentityMutations<F extends SeededIdentity>(
  sourceFiles: readonly string[],
): ((fixture: F) => void)[] {
  const digests = sourceFiles.map((name) => (fixture: F) => {
    assert.ok(Object.hasOwn(fixture.sourceHashes, name), `fixture records no ${name} digest`);
    fixture.sourceHashes[name] = "stale";
  });
  return [
    (fixture: F) => {
      fixture.schema = 2;
    },
    (fixture: F) => {
      fixture.sourceHash = "stale";
    },
    (fixture: F) => {
      fixture.bash = "GNU bash, version 5.2.0";
    },
    (fixture: F) => {
      fixture.oraclePath = "/bin/bash";
    },
  ].concat(digests);
}

export function observation(patch: Partial<ProcessResult> = {}): ProcessResult {
  return {
    status: 0,
    signal: null,
    timedOut: false,
    error: null,
    stdout: Buffer.from("ok\n"),
    stderr: Buffer.alloc(0),
    ...patch,
  };
}

/** Process differences that a strict status/stdout comparator never forgives. */
const strictMismatches: readonly Partial<ProcessResult>[] = [
  { status: 1 },
  { stdout: Buffer.from("ok") },
  { stdout: Buffer.from("ok\nextra\n") },
  { signal: "SIGKILL" },
  { timedOut: true },
  { error: "ETIMEDOUT" },
  {
    status: 2,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from("shell-engine: unsupported syntax\n"),
  },
];

/**
 * Asserts that `matches` accepts identical observations, including raw binary stdout, and
 * rejects every status, stdout, signal, timeout, error and unsupported-diagnostic difference
 * from `base`. `extraMismatches` adds a generator's own rejected differences.
 */
export function assertStrictMatches(
  matches: (expected: ProcessResult, actual: ProcessResult) => boolean,
  {
    base = observation,
    extraMismatches = [],
  }: {
    base?: (patch?: Partial<ProcessResult>) => ProcessResult;
    extraMismatches?: readonly Partial<ProcessResult>[];
  } = {},
): void {
  assert.equal(matches(base(), base()), true);
  const binary = { stdout: Buffer.from([0, 255]) };
  assert.equal(matches(base(binary), base(binary)), true);
  for (const patch of strictMismatches.concat(extraMismatches))
    assert.equal(matches(base(), base(patch)), false, `accepted ${JSON.stringify(patch)}`);
}

/** Every seed the deterministic grammar tests replay, including the zero and maximum seeds. */
export const grammarSeeds = [0, 1, 42, 0xffffffff] as const;

/**
 * Generates `seed`'s cases and asserts the invariants every finite fuzz grammar shares: the
 * stream is deterministic, starts with the fixed matrix, adds exactly `defaultCount` seeded
 * cases, has unique ids and scripts, renders each script from its case, and grants no skip
 * or unsupported exemption. Returns the cases for grammar-specific assertions.
 */
export function assertSeededGrammar<Spec, T extends Spec & { id: string; script: string }>(
  source: {
    generateCases(seed: number): T[];
    matrixCases(): T[];
    render(spec: Spec): string;
    defaultCount: number;
  },
  seed: number,
): T[] {
  const cases = source.generateCases(seed);
  const matrix = source.matrixCases();
  assert.deepEqual(cases, source.generateCases(seed));
  assert.deepEqual(cases.slice(0, matrix.length), matrix);
  assert.equal(cases.length, matrix.length + source.defaultCount);
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
  assert.equal(new Set(cases.map((item) => item.script)).size, cases.length);
  for (const item of cases) {
    assert.equal(item.script, source.render(item), item.id);
    assert.ok(!Object.hasOwn(item, "skip"), item.id);
    assert.ok(!Object.hasOwn(item, "unsupported"), item.id);
  }
  return cases;
}

/**
 * Asserts that `validateFixture` rejects a fresh fixture after each mutation, naming any
 * mutation it accepts, and rejects an explicitly requested seed that differs from the fixture.
 */
export function assertFixtureRejections<F>(
  validateFixture: (path: string, fixture: F, options: FuzzOptions) => unknown,
  {
    path,
    options,
    fixtureFor,
    mutations,
  }: {
    path: string;
    options: FuzzOptions;
    fixtureFor: () => F;
    mutations: readonly ((fixture: F) => unknown)[];
  },
): void {
  for (const [index, mutate] of mutations.entries()) {
    const fixture = fixtureFor();
    mutate(fixture);
    assert.throws(
      () => validateFixture(path, fixture, options),
      Error,
      `mutation ${index} was accepted: ${mutate}`,
    );
  }
  assert.throws(
    () => validateFixture(path, fixtureFor(), { ...options, seed: 42, explicitSeed: true }),
    /seed/,
    "an explicit seed that differs from the fixture was accepted",
  );
}

/**
 * Asserts the CLI contract the replaying fuzzers share: default and inline counts, a zero
 * seed, repeated replays, and rejection of out-of-range count, seed and timeout values,
 * unknown flags and capture modes that could pass a candidate off as the oracle.
 */
export function assertBoundedOptions(
  optionsFor: (args: string[]) => { count: number; seed: number; replays: readonly string[] },
  {
    defaultCount,
    maxCount,
    extraRejected = [],
  }: { defaultCount: number; maxCount: number; extraRejected?: readonly string[][] },
): void {
  assert.equal(optionsFor([]).count, defaultCount);
  assert.equal(optionsFor(["--count=3"]).count, 3);
  assert.equal(optionsFor(["--seed", "0"]).seed, 0);
  assert.equal(optionsFor(["--replay", "a", "--replay", "b"]).replays.length, 2);
  const rejected = [
    ["--count", String(maxCount + 1)],
    ["--count", "-1"],
    ["--count", "1.5"],
    ["--seed", "-1"],
    ["--seed", "4294967296"],
    ["--timeout-ms", "0"],
    ["--timeout-ms", "30001"],
    ["--record-oracle", "a", "--replay", "b"],
    ["--self-control", "--shell", "/usr/bin/bash"],
    ["--unknown", "x"],
  ].concat(extraRejected);
  for (const args of rejected) assert.throws(() => optionsFor(args), Error, args.join(" "));
}

export function recordedCases<T>(cases: readonly T[]) {
  return cases.map((item) => ({
    case: item,
    bash: {
      status: 0,
      signal: null,
      timedOut: false,
      error: null,
      stdoutBase64: "",
      stderrBase64: "",
    },
  }));
}

export function syntheticFixture<T>(source: {
  generateCases(seed: number, count: number): T[];
  fingerprint(): string;
  sourceHashes(): Record<string, string>;
  defaultTimeoutMs: number;
  environment: unknown;
  coverage(cases: T[]): unknown;
}): import("../../fuzz-shell-results.ts").FuzzFixture<T> {
  const cases = source.generateCases(1, 0);
  return {
    schema: 1,
    sourceHash: source.fingerprint(),
    sourceHashes: source.sourceHashes(),
    timeoutMs: source.defaultTimeoutMs,
    environment: source.environment,
    coverage: source.coverage(cases),
    seed: 1,
    count: 0,
    bash: "GNU bash, version 5.3.15(1)-release (test)",
    oraclePath: "/usr/bin/bash",
    provenance: "oracle-only",
    cases: recordedCases(cases),
  };
}
