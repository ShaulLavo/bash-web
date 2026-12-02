#!/usr/bin/env node
// Differential readonly declaration and scalar mutation checks. Bash observations
// are recorded once and replayed in CI without relying on the runner's Bash.
import { runProcessFuzzer, seededCases, type ProcessFuzzerSpec } from "./fuzz-shell-process.ts";
import { isRecord, type Random } from "./fuzz-shell-results.ts";

type Case = { id: string; script: string };

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const values = ["", "1", "2", "7"];
const names = ["x", "counter42", "_item", "result"];

function fixedCases(): Case[] {
  const scripts = [
    "f() { readonly y; local x=1 y=$(( x )); echo y=$y; }; f; echo y=$y",
    "readonly x=1; ((x=2)); printf '<%s>\\n' status=$? x=$x",
    "readonly x; x=2; printf '<%s>\\n' status=$? x=$x",
    "f() { local x=1; readonly x; ((x=2)); printf '<%s>\\n' status=$? x=$x; }; f; printf '<%s>\\n' x=$x",
    "f() { local x=1; readonly x; g() { local x=2; ((x=3)); printf '<%s>\\n' status=$? x=$x; }; g; printf '<%s>\\n' x=$x; }; f",
    "readonly x=1; export x; printf '<%s>\\n' x=$x",
    "readonly x=1; ((x+=2)); printf '<%s>\\n' status=$? x=$x",
    "f() { readonly y; local x=3 y=$((x+2)); printf '<%s>\\n' status=$? y=$y; }; f",
    'readonly x=1; echo "$((x=2))"; echo skipped\nprintf "%s\\n" after=$? x=$x',
    'readonly x=1; x=2; echo skipped\nprintf "%s\\n" after=$? x=$x',
    'readonly x; echo "${x:=2}"; echo skipped\nprintf "%s\\n" after=$? "${x-unset}"',
  ];
  return scripts.map((script, index) => ({ id: `fixed-${index}`, script }));
}

function generatedCase(random: Random, index: number): string {
  const name = random.pick(names);
  const value = random.pick(values);
  const expression = `${1 + (random.next() % 8)}+${random.next() % 5}`;
  const observe = `printf '<%s>\\n' "status=$?" "value=$${name}" "set=\${${name}+yes}"`;
  const kind = index % 6;
  if (kind === 0) {
    return `f() { readonly ${name}=${quote(value)}; local before=1 ${name}=$(( ${expression} )) after=2; ${observe}; printf '<%s>\\n' "$before" "$after"; }; f; ${observe}`;
  }
  if (kind === 1) {
    return `f() { local ${name}=${quote(value)}; readonly ${name}; (( ${name}=${expression} )); ${observe}; }; f; ${observe}`;
  }
  if (kind === 2) {
    const mutation = random.pick([
      `${name}=${expression}`,
      `${name}+=2`,
      `${name}++`,
      `++${name}`,
      `0&&(${name}=2)`,
      `1||(${name}=2)`,
      `${name}=(saved=3)`,
    ]);
    const command = random.pick([
      `(( ${mutation} ))`,
      `let ${quote(mutation)}`,
      `printf '<%s>\\n' "$(( ${mutation} ))"`,
      `v=abcdef; printf '<%s>\\n' "\${v:(${mutation}):1}"`,
    ]);
    return `readonly ${name}=${quote(value)}; ${command}; ${observe}; printf '<%s>\\n' "$saved"`;
  }
  if (kind === 3) {
    return `f() { local ${name}=1; readonly ${name}; g() { local ${name}=2; (( ${name}=${expression} )); ${observe}; }; g; (( ${name}=4 )); ${observe}; }; f; ${name}=5; ${observe}`;
  }
  if (kind === 4) {
    return `readonly ${name}; printf '<%s>\\n' "\${${name}:=\${saved:=kept}}"; ${observe}`;
  }
  return `text='a b'; readonly ${name}=$text; readonly ${name}=changed other=$text; ${observe}; export ${name}=changed final=$text; ${observe}; printf '<%s>\\n' "$other" "$final"`;
}

function generate(seed: number, count: number): Case[] {
  return seededCases(fixedCases(), seed, count, (random, index) => ({
    script: generatedCase(random, index),
  }));
}

const spec: ProcessFuzzerSpec<Case> = {
  name: "readonly",
  defaults: { count: 256, seed: 17 },
  missingShell: "missing shell-engine: ",
  generate,
  parseCase(entry) {
    if (!isRecord(entry) || !isRecord(entry.case)) throw new Error("invalid readonly fixture case");
    if (typeof entry.case.id !== "string" || typeof entry.case.script !== "string")
      throw new Error("invalid readonly fixture case");
    return { id: entry.case.id, script: entry.case.script };
  },
  checkFixture(_path, fixture, options) {
    if (fixture.count !== options.count || fixture.timeoutMs !== options.timeout)
      throw new Error("fixture options differ");
    if (!fixture.bash.startsWith("GNU bash, version 5.3.15"))
      throw new Error("fixture oracle differs");
    if (fixture.seed !== options.seed) throw new Error("fixture seed differs");
  },
};

runProcessFuzzer(spec);
