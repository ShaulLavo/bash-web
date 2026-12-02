#!/usr/bin/env node
// Original bounded builtin-only job observation grammar. External inherited
// descendants are exercised by RuntimeAbi controls, not simulated by this gate.
import { existsSync } from "node:fs";
import {
  parseFrozenFixture,
  bashBin,
  isRecord,
  runIfMain,
  seededFuzzer,
  type FuzzFixture,
  type FuzzOptions,
} from "./fuzz-shell-results.ts";

type Spec = { family: string; scope: string; status: number | undefined };
export type Case = Omit<Spec, "status"> & {
  status: number;
  id: string;
  tags: string[];
  script: string;
};
type Fixture = FuzzFixture<Case>;

export const defaultCount = 96;
export const defaultTimeoutMs = 2000;
export const scopes = ["top", "function", "subshell"];
export const statuses = [0, 1, 7, 42];
export const families = [
  "wait-pid",
  "wait-job",
  "wait-all",
  "wait-order",
  "wait-pipeline",
  "wait-empty",
  "wait-unknown",
  "nested-parent-status",
  "nested-owned-status",
  "jobs-after-wait",
  "jobs-one-shot",
  "kill-completed",
];
export const generatedStatuses = Array.from({ length: 256 }, (_, status) => status).filter(
  (status) => !statuses.includes(status),
);
export const maxGeneratedCount = families.length * scopes.length * generatedStatuses.length;
export const environment = {
  locale: "C",
  path: "/usr/bin:/bin",
  stdin: "empty",
  shellArgs: ["-c", "SCRIPT"],
  jobControl: "off",
  scope: "builtin-only direct children; inherited external descendants require RuntimeAbi tests",
  completionBarrier: "poll kill -0 on direct child; no fixed sleeps or output-order races",
};
const waveQueue = "/work/tmp/wave-heavy/run.sh";
const observe = 'jl_status=$?; printf "status=%s\\n" "$jl_status"; exit "$jl_status"';
const completionBarrier = 'while kill -0 "$jl_pid" 2>/dev/null; do :; done';
const printStatus = (name: string) => `printf '${name}=%s\\n' "$?"`;
const snapshot = (name: string) =>
  `jobs >jl_${name}; ${printStatus("jobs-" + name)}; ` +
  `while read -r jl_line; do case "$jl_line" in *Done*) printf '${name}=Done\\n';; *Exit*) printf '${name}=Exit\\n';; *Running*) printf '${name}=Running\\n';; esac; done <jl_${name}`;

export function render(spec: Spec): string {
  if (
    !families.includes(spec.family) ||
    !scopes.includes(spec.scope) ||
    typeof spec.status !== "number" ||
    !Number.isInteger(spec.status) ||
    spec.status < 0 ||
    spec.status > 255
  )
    throw new Error("invalid job-lifetime specification");
  const spawn = `(exit ${spec.status}) & jl_pid=$!`;
  const waitPid = 'wait "$jl_pid"';
  let body;
  switch (spec.family) {
    case "wait-pid":
      body = `${spawn}; ${waitPid}; ${printStatus("first")}; ${waitPid}`;
      break;
    case "wait-job":
      body = `${spawn}; wait %1; ${printStatus("first")}; wait %1; ${printStatus("again")}; ${waitPid}`;
      break;
    case "wait-all":
      body = `${spawn}; wait; ${printStatus("all")}; ${waitPid} 2>/dev/null; ${printStatus("forgotten-pid")}; wait %1 2>/dev/null`;
      break;
    case "wait-order":
      body = `${spawn}; (exit ${(spec.status + 1) % 256}) & jl_other=$!; wait "$jl_other"; ${printStatus("second-launched")}; ${waitPid}`;
      break;
    case "wait-pipeline":
      body = `true | (exit ${spec.status}) & jl_pid=$!; ${waitPid}; ${printStatus("pipeline")}; ${waitPid}`;
      break;
    case "wait-empty":
      body = `wait; ${printStatus("empty")}; ${spawn}; ${waitPid}; ${printStatus("child")}; wait`;
      break;
    case "wait-unknown":
      body = `${spawn}; ${waitPid}; wait 2147483647 2>/dev/null; ${printStatus("unknown-pid")}; ${waitPid}; ${printStatus("remembered")}; wait %9 2>/dev/null`;
      break;
    case "nested-parent-status":
      body = `${spawn}; ( ${waitPid} 2>/dev/null; ${printStatus("not-own-child")} ); ${waitPid}`;
      break;
    case "nested-owned-status":
      body = `( ${spawn}; ${waitPid}; exit "$?" ) & jl_pid=$!; ${waitPid}`;
      break;
    case "jobs-after-wait":
      body = `${spawn}; ${waitPid}; ${printStatus("wait")}; ${snapshot("consumed")}; wait %1 2>/dev/null; ${printStatus("gone-job")}; ${waitPid}`;
      break;
    case "jobs-one-shot":
      body = `${spawn}; ${completionBarrier}; ${snapshot("first")}; ${snapshot("second")}; wait %1 2>/dev/null; ${printStatus("gone-job")}; ${waitPid}`;
      break;
    case "kill-completed":
      body = `${spawn}; ${completionBarrier}; kill -0 "$jl_pid" 2>/dev/null; ${printStatus("numeric-zero")}; kill "$jl_pid" 2>/dev/null; ${printStatus("numeric-kill")}; kill %1 2>/dev/null; ${printStatus("percent-kill")}; ${snapshot("done")}; kill %1 2>/dev/null; ${printStatus("gone-kill")}; ${waitPid}`;
      break;
  }
  if (spec.scope === "function") body = `jl_scope() { ${body}; }; jl_scope`;
  else if (spec.scope === "subshell") body = `( ${body} )`;
  return `${body}\n${observe}\n`;
}
function makeCase(id: string, spec: Spec): Case {
  const script = render(spec);
  if (typeof spec.status !== "number") throw new Error("invalid job-lifetime specification");
  return {
    id,
    ...spec,
    status: spec.status,
    tags: [spec.family, "scope=" + spec.scope, "status=" + spec.status],
    script,
  };
}
export function matrixCases(): Case[] {
  const result: Case[] = [];
  for (const family of families)
    for (const scope of scopes)
      for (const status of statuses)
        result.push(makeCase("matrix-" + result.length, { family, scope, status }));
  return result;
}
export function generateCases(seed: number, count = defaultCount): Case[] {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("invalid uint32 seed");
  if (!Number.isSafeInteger(count) || count < 0 || count > maxGeneratedCount)
    throw new Error(`invalid count (0..${maxGeneratedCount})`);
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  // Sample semantic tuples without replacement. Non-matrix byte statuses make
  // every generated script new, not just a fresh id on an existing observation.
  const available = Array.from({ length: maxGeneratedCount }, (_, index) => index);
  const result = matrixCases();
  for (let index = 0; index < count; index++) {
    const selected = next() % available.length;
    const tuple = available[selected];
    available[selected] = available[available.length - 1];
    available.pop();
    result.push(
      makeCase("generated-" + index, {
        family: families[Math.floor(tuple / (scopes.length * generatedStatuses.length))],
        scope: scopes[Math.floor(tuple / generatedStatuses.length) % scopes.length],
        status: generatedStatuses[tuple % generatedStatuses.length],
      }),
    );
  }
  return result;
}
export function coverage(cases: Case[]) {
  const unique = (key: "family" | "scope" | "status") =>
    Array.from(new Set(cases.map((item) => item[key]))).sort();
  return { families: unique("family"), scopes: unique("scope"), statuses: unique("status") };
}
function parseStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new Error("invalid source hashes");
  const entries = Object.entries(value).map(([key, hash]) => {
    if (typeof hash !== "string") throw new Error("invalid source hash");
    return [key, hash];
  });
  return Object.fromEntries(entries);
}

export function parseFixture(path: string, value: unknown, options: FuzzOptions): Fixture {
  return parseFrozenFixture<Case, Fixture>(path, value, options, {
    name: "job",
    valid: (raw) => typeof raw.oraclePath === "string" && typeof raw.provenance === "string",
    fields: (raw) => ({
      sourceHashes: parseStringRecord(raw.sourceHashes),
      oraclePath: raw.oraclePath as string,
      environment: raw.environment,
      provenance: raw.provenance as string,
    }),
    generateCases,
    coverage,
    validate: validateFixture,
  });
}
const fuzzer = seededFuzzer({
  name: "job-lifetime",
  source: "fuzz-shell-job-lifetime.ts",
  usage:
    "Usage: node scripts/fuzz-shell-job-lifetime.ts [--shell PATH] [--seed N] [--count 96]\n  --record-oracle PATH  Bash-only recording\n  --record PATH         Record only a strict candidate match\n  --replay PATH         Strict stdout/status replay; repeatable; never invokes Bash\n  --self-control        Independent Bash 5.3.15 observations\n  --output PATH         Bounded diagnostics\nBuiltin-only wait/status/one-shot jobs; external descendants require RuntimeAbi tests.\nNo automatic build. Self-queues through wave-heavy --class light.",
  defaultCount,
  defaultTimeoutMs,
  maxGeneratedCount,
  environment,
  generateCases,
  coverage,
  queue: () =>
    existsSync(waveQueue) ? { command: [bashBin, waveQueue], coreLimit: false } : undefined,
  parseFixture,
});
export const { sourceFiles, sourceHashes, fingerprint, optionsFor, validateFixture, execute } =
  fuzzer;
runIfMain(import.meta.url, fuzzer.main);
