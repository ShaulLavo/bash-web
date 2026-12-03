#!/usr/bin/env node
// Differential arithmetic and scalar-slice checks. Recorded Bash observations
// are replayed in CI without relying on the runner's installed Bash version.
import { runProcessFuzzer, seededCases, type ProcessFuzzerSpec } from "./fuzz-shell-process.ts";
import { isRecord, xorshift32, type Random } from "./fuzz-shell-results.ts";

type Case = { id: string; context: string; script: string };

const contexts = ["expansion", "command", "let", "substring"];
const binary = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "&",
  "^",
  "|",
  "&&",
  "||",
  ",",
];
const assignments = ["=", "+=", "-=", "*=", "/=", "%=", "<<=", ">>=", "&=", "^=", "|="];
const numbers = [
  "0",
  "1",
  "2",
  "3",
  "7",
  "63",
  "64",
  "0xff",
  "077",
  "2#101",
  "16#ff",
  "36#Z",
  "64#_",
  "64#@",
  "9223372036854775807",
  "9223372036854775808",
  "18446744073709551615",
  "18446744073709551616",
];
const values = ["", "abcdef", "a b:c", "héllo", "日本語", "a\tb\nc", "don't", "${x}"];
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function expression(random: Random, depth: number): string {
  if (depth === 0) return random.pick(numbers.concat(["x", "y", "z", "missing"]));
  const kind = random.next() % 8;
  if (kind === 0) return random.pick(["+", "-", "!", "~"]) + `(${expression(random, depth - 1)})`;
  if (kind === 1) return random.pick(["++x", "y++", "--y", "x--"]);
  if (kind === 2)
    return `(${random.pick(["x", "y", "z"])}${random.pick(assignments)}(${expression(random, depth - 1)}))`;
  if (kind === 3)
    return `(${expression(random, depth - 1)})?(${expression(random, depth - 1)}):(${expression(random, depth - 1)})`;
  const op = random.pick(binary);
  // Keep exponentiation bounded by construction, without hiding negative-exponent
  // behavior: fixed regressions below cover that arithmetic error explicitly.
  const right = op === "**" ? String(random.next() % 8) : expression(random, depth - 1);
  return `(${expression(random, depth - 1)})${op}(${right})`;
}

const after = "printf '<%s>\\n' status=$? x=$x y=$y z=$z following";
function wrapped(
  context: string,
  expr: string,
  setup = "x=7; y=3; z=0; unset missing",
  value = "abcdef",
  length: string | null = "3",
  quoted = true,
): string {
  if (context === "expansion") return `${setup}; printf '<%s>\\n' "$(( ${expr} ))"; ${after}`;
  if (context === "command") return `${setup}; (( ${expr} )); ${after}`;
  if (context === "let") return `${setup}; let ${quote(expr)}; ${after}`;
  const slice = length === null ? `\${v:(${expr})}` : `\${v:(${expr}):(${length})}`;
  return `${setup}; v=${quote(value)}; printf '<%s>\\n' ${quoted ? `"${slice}"` : slice} following; ${after}`;
}

function fixedCases(): Case[] {
  const cases: Case[] = [];
  const add = (id: string, context: string, expr: string, setup?: string) =>
    cases.push({ id, context, script: wrapped(context, expr, setup) });
  const expressions = [
    "1+2*3",
    "2**3**2",
    "-2**2",
    "1<<2+1",
    "1|2&4",
    "1||0&&0",
    "x=y=9",
    "x+=y*=2",
    "x++ + x",
    "++x + x++",
    "x=(x=9)+1",
    "x+=x=4",
    "x*=x=4",
    "x<<=x=2",
    "x++**2",
    "++x**2",
    "1?x=2:y=3",
    "0?x=2:y=3",
    "1?2:0?3:4",
    "0?2:1?3:4",
    "1?2,3:4",
    "0?2:3,4",
    "1==2<3",
    "1&2==2",
    "1^3|4",
    "2**3*4+1",
    "0 && (x=99)",
    "1 || (x=99)",
    "1 ? x++ : y++",
    "0 ? x++ : y++",
    "0 && 1/0",
    "1 || 1/0",
    "1 ? 3 : 1/0",
    "0 ? 1/0 : 3",
    "x=4, y=x+2, y",
    "-9223372036854775808/-1",
    "-9223372036854775808%-1",
    "2**63",
    "1<<-1",
    "-8>>65",
    "64#_",
    "64#@",
    "08",
    "0x",
    "2#2",
    "1#0",
    "65#1",
    "10#",
    "1A#1",
    "1_#1",
    "é",
    "x.y",
    "1/0",
    "1%0",
    "2**-1",
    "(1+)",
    "1=2",
    "++1",
    "x+",
    "1 2",
    "0 && 09",
    "1 || 09",
    "1 ? 2 : 09",
    "",
    "()",
    "x=5,1/0",
  ];
  for (const context of contexts.slice(0, 3)) {
    for (const [index, expr] of expressions.entries())
      add(`fixed-${context}-${index}`, context, expr);
    for (const [index, setup] of [
      "x='y+2'; y=3; z=0",
      "x='y++'; y=3; z=0",
      "x=x; y=3; z=0",
      "x=y; y=x; z=0",
      "x='(x=1)+x'; y=3; z=0",
      "x='(y-=1)>0?x:1'; y=3; z=0",
    ].entries())
      add(`recursive-${context}-${index}`, context, "x+x", setup);
  }
  for (const [index, expr] of [
    "$x+1",
    "${x}+1",
    "${missing:-2}+1",
    "$((x+1))+2",
    '"$x"+1',
    "x\\\n+1",
    "x=2,$x",
    "x=2,${x}",
    "x=2,$((x+1))",
    "0 && ${missing:=4}",
    "$(echo 2)+1",
    "`echo 2`+1",
    "$(printf '%s' \"$x\")*2",
    "x=$(echo 4),x",
    "$(exit 3)1",
    "0 && $(echo 5)",
    "$(echo 1 +) 2",
    "$(x=9; echo $x)+x",
    "$((0 + $(echo 3)))",
  ].entries()) {
    for (const context of ["expansion", "command"])
      add(`textual-${context}-${index}`, context, expr);
  }
  for (const [index, entry] of (
    [
      ["0", "-1", "abc"],
      ["1", "-1", "abc"],
      ["2", "-2", "abc"],
      ["99", "1/0", "abc"],
      [" -99", "-99", "abc"],
      [" -2", "2", "héllo"],
      ["1+1", "1+1", "日本語"],
      ["(x=1)", "(y=2)", "abc"],
      ["(x=99)", "(y=99)", "abc"],
      ["0", "-1", ""],
      ["1/0", "1", ""],
      ["0", "08", "abc"],
      ["0", null, "abc"],
      [" -1", null, "héllo"],
      ["1/0", null, "abc"],
      ["(x=1)", null, "日本語"],
    ] satisfies [string, string | null, string][]
  ).entries()) {
    for (const quoted of [false, true])
      cases.push({
        id: `slice-${index}-${quoted}`,
        context: "substring",
        script: wrapped("substring", entry[0], undefined, entry[2], entry[1], quoted),
      });
  }
  for (const [index, script] of [
    'unset v x y; printf \'<%s>\\n\' "${v:++x:1/0}" "${x-unset}" following',
    'v=abc; x=1; printf \'<%s>\\n\' "${v:99:(x=8)}" "$x" following',
    "v=abc; printf '<%s>\\n' \"${v:}\" following; echo after",
    "v=abc; printf '<%s>\\n' \"${#v:1:2}\" following; echo after",
    "v=abc; printf '<%s>\\n' \"${v:0:-99}\" following; echo after",
    "unset u; v=abc; printf '<%s>\\n' \"${u:-${v:1+1:1}}\" following",
    "unset u; printf '<%s>\\n' \"${u:-$((1+2*3))}\" following",
    "let 'x=1' 'x+=2'; printf '<%s>\\n' status=$? x=$x",
    "let; printf '<%s>\\n' status=$? following",
    'v=abcdef; printf \'<%s>\\n\' "${v:(v=3):1}" "$v" following',
    'v=abcdef; printf \'<%s>\\n\' "${v:1:(v=2)}" "$v" following',
    'x=1; printf \'<%s>\\n\' "$((x=2,$x))" "$x" following',
    'x=1; printf \'<%s>\\n\' "$((x=2,${x}))" "$x" following',
    'x=1; printf \'<%s>\\n\' "$((x=2,$((x+1))))" "$x" following',
    'unset x; printf \'<%s>\\n\' "$((0 && ${x:=4}))" "$x" following',
    "x=1; let 'x=2,$x'; printf '<%s>\\n' status=$? x=$x following",
    "IFS=1; printf '<%s>\\n' $((11)) following",
    "IFS=-; printf '<%s>\\n' $((-2)) following",
    "IFS=,; v=a1b; printf '<%s>\\n' pre$v$((IFS=1))",
    "IFS=,; v=a1b; s=xyz; printf '<%s>\\n' pre$v${s:(IFS=1):1}",
    "v=abc; (( ${v:1/0} )); echo after",
    "v=abc; (( ${v:0:1/0} )); echo after",
    "v=abc; (( ${v:0:-99} )); echo after",
    "unset u; x=1; printf '%s\\n' \"${u:-$((1 + ${x:-')'}))}\"",
    "unset u; x=1; printf '%s\\n' \"${u:-$((1 + ${x:-'('}))}\"",
    "unset unused; f() { printf '%s\\n' \"${unused:-${1:1:1}}\"; }; f abc",
    "unset unused; f() { printf '%s\\n' \"${unused:-${#:0:1}}\"; }; f abc def",
    "unset unused; false; printf '%s\\n' \"${unused:-${?:0:1}}\"",
  ].entries())
    cases.push({ id: `boundary-${index}`, context: "boundary", script });
  for (const [index, setup] of ["u=2", "unset u"].entries()) {
    cases.push({
      id: `quoted-unused-boundary-${index}`,
      context: "boundary",
      script: `v=abcdef; ${setup}; printf '<%s>\\n' "\${v:0:\${u:-'<(bad'}}"; echo after`,
    });
  }
  for (const [index, command] of [
    'printf "%s\\n" "$((1/0))"',
    "result=$((1/0))",
    'printf "%s\\n" "$((echo unexpected [))"',
    'v=abc; printf "%s\\n" "${v:1/0}"',
    'v=abcdef; printf "%s\\n" "${v:1>>(+(2))}"',
    'present=ok; printf "%s\\n" "${present:-${v:1>>(+(2))}}"',
    '{ printf "%s\\n" "$((1/0))"; echo inner; }',
    'f() { printf "%s\\n" "$((1/0))"; echo inner; }; f',
    'printf "%s\\n" "$((1/0))" && echo inner',
    'printf "%s\\n" "$((1/0))" || echo inner',
  ].entries()) {
    for (const separator of [";", "\n"]) {
      cases.push({
        id: `read-unit-${index}-${separator === ";" ? "same" : "next"}`,
        context: "boundary",
        script: `${command}; echo skipped${separator}printf '<%s>\\n' after=$?`,
      });
    }
  }
  for (const offset of ["0", "1", "2", "4", "5", " -1", " -4", " -5", "x++", "1/0"]) {
    for (const length of [null, "0", "2", "-1", "1/0"]) {
      positionalSliceCases(cases, offset, length);
    }
  }
  return cases;
}

function positionalSliceCases(cases: Case[], offset: string, length: string | null) {
  for (const quoted of [true, false]) {
    const token = `\${@:${offset}${length === null ? "" : `:${length}`}}`;
    cases.push({
      id: `positional-slice-${offset}-${length}-${quoted}`,
      context: "substring",
      script: `x=1; f() { printf '<%s>\\n' ${quoted ? `"${token}"` : token} tail; echo x=$x; }; f 'a b' '' c`,
    });
  }
}

// A separate stream exercises shell grammar boundaries without depending on
// the arithmetic expression generator's variable names or parenthesis shape.
function boundaryCases(seed: number, count = 256): Case[] {
  const random = xorshift32(seed ^ 0xa7614b2d, 1);
  const cases: Case[] = [];
  for (let index = 0; index < count; index++) {
    const name = random.pick(["alpha", "_item", "counter42", "result"]);
    const other = random.pick(["beta", "_rhs", "n17"]);
    const n = String(1 + (random.next() % 5));
    const m = String(1 + (random.next() % 5));
    const space = random.pick(["", " ", "  ", "\t"]);
    const grammar = random.pick([
      n,
      `(${n})`,
      `((${n}))`,
      `+(${n})`,
      `-(${n})`,
      `~(${n})`,
      `!(${n})`,
      `(${name}+=(${other}))`,
      `(${name}=(${other}))`,
      `(${name}|=(${n}))`,
      `(${name}^=(${n}))`,
      `(${name}&=(${n}))`,
      `(${n})+(${m})`,
      `(${n})**(${m})`,
      `(${n})>>(${m})`,
      `(${n})&&(${m})`,
      `(${name})?(${n}):(${m})`,
      `"${n}"`,
      `'${n}'`,
      `(${space}${name}+=(${other})${space})`,
    ]);
    const body = random.next() % 2 ? grammar : space + grammar;
    const op = random.pick(["<", ">", "<<", ">>"]);
    const expr = `(${n})${space}${op}${space}(${body})`;
    const field = random.next() % 2 === 0;
    const slice = field ? `\${${name}:(${expr}):1}` : `\${${name}:0:(${expr})}`;
    const value = random.pick(values);
    const setup = `${random.next() % 5 ? `${name}=${quote(value)}` : `unset ${name}`}; ${other}=${m}`;
    const operand = random.next() % 2 ? `"${slice}"` : slice;
    const context = random.pick([
      "word",
      "assignment",
      "arithmetic",
      "arithmetic-expansion",
      "default",
      "unused-default",
      "inactive",
      "function",
      "unused-function",
      "earlier-line",
    ]);
    let script = "";
    if (context === "earlier-line")
      script = `${setup}; printf '<%s>\\n' before\n printf '<%s>\\n' ${operand}; echo after`;
    if (context === "assignment")
      script = `${setup}; saved=${operand}; printf '<%s>\\n' "$saved"; echo after`;
    if (context === "arithmetic-expansion")
      script = `${setup}; printf '<%s>\\n' "$(( ${slice} ))"; echo after`;
    if (context === "unused-default")
      script = `${setup}; present=ok; printf '<%s>\\n' "\${present:-${slice}}"; echo after`;
    if (context === "inactive")
      script = `${setup}; false && printf '<%s>\\n' ${operand}; echo after`;
    if (context === "unused-function")
      script = `${setup}; f() { printf '<%s>\\n' ${operand}; }; echo after`;
    if (context === "arithmetic")
      script = `${setup}; (( ${slice} )); printf '<%s>\\n' status=$?; echo after`;
    if (context === "default")
      script = `${setup}; unset absent; printf '<%s>\\n' "\${absent:-${slice}}"; echo after`;
    if (context === "function")
      script = `${setup}; f() { printf '<%s>\\n' ${operand}; }; f; echo after`;
    if (context === "word") script = `${setup}; printf '<%s>\\n' ${operand}; echo after`;
    cases.push({ id: `grammar-${index}`, context: `boundary-${context}`, script });
  }
  return cases;
}

function generate(seed: number, count: number): Case[] {
  return seededCases(fixedCases(), seed, count, (random, index) => {
    const context = contexts[index % contexts.length];
    const expr = expression(random, 1 + (random.next() % 3));
    const length = random.pick(["0", "1", "3", "-1", "-9", "y", "x++", "1/0", null]);
    return {
      context,
      script: wrapped(
        context,
        expr,
        undefined,
        random.pick(values),
        length,
        random.next() % 2 === 0,
      ),
    };
  }).concat(boundaryCases(seed));
}

const spec: ProcessFuzzerSpec<Case> = {
  name: "arithmetic",
  defaults: { count: 3000, seed: 7 },
  missingShell: "Build a native shell-engine first, or pass --shell PATH: ",
  generate,
  parseCase(entry) {
    if (!isRecord(entry) || !isRecord(entry.case)) throw new Error("invalid fixture case");
    if (
      typeof entry.case.id !== "string" ||
      typeof entry.case.context !== "string" ||
      typeof entry.case.script !== "string"
    )
      throw new Error("invalid fixture case");
    return { id: entry.case.id, context: entry.case.context, script: entry.case.script };
  },
  checkFixture(path, fixture, options) {
    if (fixture.count !== options.count) throw new Error("fixture count differs");
    if (
      fixture.timeoutMs !== options.timeout ||
      !fixture.bash.startsWith("GNU bash, version 5.3.15")
    )
      throw new Error("fixture oracle/timeout differs");
    const filenameSeed = /seed-(\d+)\.json$/.exec(path);
    if (filenameSeed && Number(filenameSeed[1]) !== fixture.seed)
      throw new Error("fixture filename seed differs");
  },
  summarize(cases, matched) {
    const byContext: Record<string, { MATCH: number; MISMATCH: number }> = {};
    for (const [index, test] of cases.entries())
      (byContext[test.context] ??= { MATCH: 0, MISMATCH: 0 })[
        matched[index] ? "MATCH" : "MISMATCH"
      ]++;
    return { byContext };
  },
};

runProcessFuzzer(spec);
