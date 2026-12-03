# Duplicate baseline burn-down

Status: Approved

## Scope and immutable starting evidence

The inventory starts at `53e158770aaab1d8a6ced9773319779030d47b04` on October 31, 2026.
The committed baseline allows **328 exact occurrences across 323 fingerprints** and **14 structural occurrences across 14 fingerprints**.
The real starting scans find 328 exact occurrences and 12 structural occurrences. Two structural fingerprints are already stale.
Do not call deferred production code intentional. No upstream or generated exceptions are claimed in this pass.

Run the current inventory with:

```sh
node scripts/check-duplicates.ts --report /work/tmp/bash-web-duplicate-report.json
```

Each report row carries its fingerprint, both source ranges, token count, and disposition.
`quality/duplicates-*.json` holds the reviewed one-line reason for every retained fingerprint.
The recorder only removes entries or lowers multiplicities. The normal check also compares counts with `DUPLICATES_BASE_REF`, default `origin/main` locally and `HEAD^` in GitHub Actions.
Do not create new fingerprint allowances to make a lower aggregate count pass.

## Fixed in this lane

Share synthetic process observations and encoded empty case records in `scripts/fuzz-test-observation.ts`.
Use one typed synthetic fixture builder in the functions, path, job-lifetime, and printf tests.
No fuzzer source, frozen fixture, Bash observation, or protected pin changes.

The functions, job-lifetime, path and printf fuzz tests share the seeded-grammar invariants, strict comparator probes, fixture mutation rejection and CLI bounds in `scripts/compat/fuzz/fuzz-test-observation.ts`. Each test still lists its own mutations and grammar-specific checks. Test files are not part of any fixture fingerprint.

<a id="frozen-fuzzer-sources"></a>

## Frozen fuzzer sources

The four fuzzer groups below change sources that committed `scripts/fixtures/*.json` records hash, so each edit rewrites those records' identity fields even when case and oracle bytes stay identical.
The schemes differ per family:

- Arithmetic and readonly hash the entry script plus `fuzz-shell-process.ts` into `sourceHash`.
- Words and parse boundaries hash only their entry script into `sourceHash`.
- Braces and substitution boundaries hash their own source plus `fuzz-shell-results.ts` into `sourceHash`.
- Control flow hashes its own source, `fuzz-shell-results.ts` and `shell-process-group.ts`; echo hashes itself, printf, control flow and results.
- Functions, job lifetime, path and printf record `sourceHashes` for their own source, `fuzz-shell-control-flow.ts`, `fuzz-shell-results.ts` and `shell-process-group.ts`, and `sourceHash` is the digest of that map.

The owner (December 2, 2026) allows dedupe PRs to refresh only `sourceHash` and `sourceHashes` in `scripts/fixtures/*.json`, following the #185 precedent. Every such PR must:

- Prove every case, seed, script, oracle result and Bash observation byte-identical with a script that compares the old and new fixtures with the hash fields removed, and post that script's output in the PR description.
- Show the frozen replay tests and every fixture-validation negative probe passing or failing exactly as before.
- Get an independent Sol review before merge.
- State in the PR description that it follows the #185 precedent.

The same terms cover parser `sources.lock.json` pins only when the pinned upstream source bytes are unchanged and only first-party wrapper or generator code moved. If a change would alter the pinned upstream bytes themselves, stop and report it to the owner as a separate question; do not make that change.

<a id="stale-fingerprints"></a>

## Remove stale fingerprints

Delete structural fingerprints `34dd3468ff269f5e` and `700126f8bb9de47b` after both real scans pass.
They are absent from the immutable starting scan, not fixed by this source cleanup.

## Deferred removal items

The groups below are executable follow-ups, not declarations that duplication is acceptable.
Every affected fingerprint and exact source range is recorded in the reasoned baseline and rerunnable report.
After each item, run its focused tests, the required repository checks, and both duplicate scans.
Run `node scripts/check-duplicates.ts --record` only after both scans pass. Confirm no new fingerprint or multiplicity was admitted.

<a id="fuzz-models"></a>

### Share fuzzer result and fixture types

Starting evidence contains 5 exact and 0 structural occurrences.

Move the repeated Options, Case, RecordedCase, Execution, and Report shapes into fuzz-shell-results.ts without broadening scenario-specific case unions.

Refreshes fixture identity; see [frozen fuzzer sources](#frozen-fuzzer-sources).

Affected paths:

- `scripts/fuzz-shell-arithmetic.ts`.
- `scripts/fuzz-shell-braces.ts`.
- `scripts/fuzz-shell-functions.ts`.
- `scripts/fuzz-shell-printf.ts`.
- `scripts/fuzz-shell-readonly.ts`.
- `scripts/fuzz-shell-substitution-boundaries.ts`.

Verification. Run the matching `test-fuzz-shell-*.ts` files, all frozen replay validators, and `npm run quality:js`. Prove case/oracle payload hashes do not change before any separately authorized fixture identity update.

<a id="fuzz-execution"></a>

### Share fuzzer process and report driving

Starting evidence contains 27 exact and 0 structural occurrences.

Extract shared process result codecs, child drain handling, mismatch accounting, replay execution, recording, and report output. Keep each grammar and reduction policy local.

Refreshes fixture identity; see [frozen fuzzer sources](#frozen-fuzzer-sources). Process teardown and recording changes must also keep the existing failure probes.

Affected paths:

- `scripts/fuzz-shell-arithmetic.ts`.
- `scripts/fuzz-shell-braces.ts`.
- `scripts/fuzz-shell-control-flow.ts`.
- `scripts/fuzz-shell-functions.ts`.
- `scripts/fuzz-shell-job-lifetime.ts`.
- `scripts/fuzz-shell-path.ts`.
- `scripts/fuzz-shell-printf.ts`.
- `scripts/fuzz-shell-readonly.ts`.
- `scripts/fuzz-shell-substitution-boundaries.ts`.

Verification. Run the matching `test-fuzz-shell-*.ts` files, all frozen replay validators, and `npm run quality:js`. Prove case/oracle payload hashes do not change before any separately authorized fixture identity update.

<a id="fuzz-options"></a>

### Share fuzzer options and deterministic seeds

Starting evidence contains 16 exact and 0 structural occurrences.

Extract the common option fields, numeric validation, queue flag, and xorshift generator into one typed helper. Preserve each grammar's defaults and zero-seed convention.

Refreshes fixture identity; see [frozen fuzzer sources](#frozen-fuzzer-sources). Extraction must prove frozen case and oracle bytes stay identical.

Affected paths:

- `scripts/fuzz-shell-arithmetic.ts`.
- `scripts/fuzz-shell-braces.ts`.
- `scripts/fuzz-shell-functions.ts`.
- `scripts/fuzz-shell-job-lifetime.ts`.
- `scripts/fuzz-shell-path.ts`.
- `scripts/fuzz-shell-printf.ts`.
- `scripts/fuzz-shell-readonly.ts`.
- `scripts/fuzz-shell-substitution-boundaries.ts`.
- `scripts/fuzz-shell-words.ts`.

Verification. Run the matching `test-fuzz-shell-*.ts` files, all frozen replay validators, and `npm run quality:js`. Prove case/oracle payload hashes do not change before any separately authorized fixture identity update.

<a id="fuzz-validation"></a>

### Share frozen fixture validation

Starting evidence contains 49 exact and 0 structural occurrences.

Consolidate the scalar header checks, oracle identity checks, case byte comparison, and output validation in fuzz-shell-results.ts. Keep schema-specific coverage and filename rules as explicit inputs.

Refreshes fixture identity; see [frozen fuzzer sources](#frozen-fuzzer-sources). The clone includes release evidence validation, so a mistake could admit a changed Bash observation; one shared validator must take schema-specific inputs and keep every existing negative probe failing.

Affected paths:

- `scripts/fuzz-shell-arithmetic.ts`.
- `scripts/fuzz-shell-braces.ts`.
- `scripts/fuzz-shell-control-flow.ts`.
- `scripts/fuzz-shell-functions.ts`.
- `scripts/fuzz-shell-job-lifetime.ts`.
- `scripts/fuzz-shell-path.ts`.
- `scripts/fuzz-shell-printf.ts`.
- `scripts/fuzz-shell-process.ts`.
- `scripts/fuzz-shell-readonly.ts`.
- `scripts/fuzz-shell-results.ts`.
- `scripts/fuzz-shell-substitution-boundaries.ts`.

Verification. Run the matching `test-fuzz-shell-*.ts` files, all frozen replay validators, and `npm run quality:js`. Prove case/oracle payload hashes do not change before any separately authorized fixture identity update.

<a id="engine-expansion"></a>

### Share expansion and arithmetic admission mechanics

Starting evidence contains 7 exact and 4 structural occurrences.

Extract the repeated admission, child Expansion construction, case-operator tables, bounded vector reservation, and pattern wrappers. Keep work charging, cancellation, quoting, and raw-byte accounting unchanged.

These blocks sit on resource-limit and expansion boundaries. A safe change needs targeted native and frozen compatibility cases for each helper. The short track prioritizes enforcement and cannot change protected compatibility evidence.

Affected paths:

- `shell/engine/src/arithmetic.rs`.
- `shell/engine/src/exec.rs`.
- `shell/engine/src/expand.rs`.
- `shell/engine/src/expand/pattern.rs`.
- `shell/engine/src/expand/replacement.rs`.

Verification. Run `npm run test:rust`, `LAYERS_BASE_REF=$(git rev-parse origin/main) npm run check:layers`, and `npm run compat:shell`. Exercise cancellation, allocation limits, and rollback cases for the changed helper.

<a id="engine-state"></a>

### Share state snapshot and assignment preparation

Starting evidence contains 3 exact and 0 structural occurrences.

Extract the repeated memory fork and assignment-name preparation in state.rs and the parameter-expansion branch construction in ast_copy.rs. Preserve rollback and allocation charging.

The copies operate on transactional bindings and memory accounting. Targeted failure-at-each-allocation tests are needed before extraction; a mechanical helper substitution is not enough evidence.

Affected paths:

- `shell/engine/src/ast_copy.rs`.
- `shell/engine/src/state.rs`.

Verification. Run `npm run test:rust`, `LAYERS_BASE_REF=$(git rev-parse origin/main) npm run check:layers`, and `npm run compat:shell`. Exercise cancellation, allocation limits, and rollback cases for the changed helper.

<a id="neutral-support"></a>

### Remove clones after the Waffle support migration

Starting evidence contains 13 exact and 1 structural occurrences.

After the executor and I/O migration lands, rescan the listed exact and structural fingerprints. Delete removed entries. Share surviving generic descriptor, cancellation, path normalization, and group-wait mechanics in Waffle, while keeping shell policy local.

The parent track exclusively owns executor.rs, io.rs, runtime.rs, runtime/wasi.rs and their adjacent process support. Editing these clones concurrently would overlap that migration.

Affected paths:

- `shell/engine/src/compat.rs`.
- `shell/engine/src/executor.rs`.
- `shell/engine/src/io.rs`.
- `shell/engine/src/process.rs`.
- `shell/engine/src/runtime.rs`.
- `shell/engine/src/runtime/tests.rs`.
- `shell/engine/src/runtime/wasi.rs`.
- `shell/engine/src/runtime_main.rs`.

Verification. Run `npm run test:rust`, `LAYERS_BASE_REF=$(git rev-parse origin/main) npm run check:layers`, and `npm run compat:shell`. Exercise cancellation, allocation limits, and rollback cases for the changed helper.

<a id="parser-scanner"></a>

### Share parser scanner transitions

Starting evidence contains 6 exact and 0 structural occurrences.

Extract the repeated escape/quote/delimiter transition handling in lexer.rs and subst_scan.rs, including the ASCII identifier rule shared with expand/operand.rs.

The lexer is protected parser-provenance code. Command substitution and expansion have different quote contexts; a shared transition helper needs the parser API and substitution-boundary regressions together.

Affected paths:

- `shell/engine/src/expand/operand.rs`.
- `shell/parser/src/parser/lexer.rs`.
- `shell/parser/src/parser/subst_scan.rs`.

Verification. Run `npm run test:rust`, parser API and bounded-printer tests, `npm run compat:shell`, and the substitution fuzz negative controls. Record any parser source change in the provenance manifest in that owning change.

<a id="engine-interpreter"></a>

### Share interpreter control and diagnostic steps

Starting evidence contains 7 exact and 0 structural occurrences.

Extract repeated stderr writes, loop-step handling, child signal forwarding, resolution diagnostics, and reader outcome handling. Preserve status, scope, cancellation, and trap ordering.

Completed on November 7, 2026: the two command-query missing-name branches share one streaming diagnostic helper. Quiet queries, original operand bytes, write order, status, cancellation, and descriptor ownership stay unchanged. Focused tests cover missing and slash-qualified operands, mixed successful queries, cancellation, and broken pipes. Removed only exact fingerprint `606b48116a4df88e` after the real check failed before extraction and both scans passed afterward. The other interpreter clones remain deferred.

interpreter.rs is under the prompt/session integration and the neutral-support migration. Concurrent edits to context, process group, and cancellation paths are not safe in this lane.

Affected paths:

- `shell/engine/src/interpreter.rs`.
- `shell/engine/src/interpreter/command_builtin.rs`.
- `shell/engine/src/interpreter/control.rs`.
- `shell/engine/src/interpreter/reader.rs`.

Verification. Run `npm run test:rust`, `LAYERS_BASE_REF=$(git rev-parse origin/main) npm run check:layers`, and `npm run compat:shell`. Exercise cancellation, allocation limits, and rollback cases for the changed helper.

<a id="parser-budget-ast"></a>

### Share parser AST and budget construction

Starting evidence contains 5 exact and 1 structural occurrences.

Consolidate repeated literal-word constructors, AST printing arms, parse budget setup, and printer quota construction. Keep test-only public wrappers out of the production implementation.

Parser provenance updates are prohibited here. Budget and printer paths enforce allocation/work limits, so the cleanup needs existing bounded-printer and parser failure tests rather than relabeling these production copies as fixtures.

Affected paths:

- `shell/parser/src/parser/ast.rs`.
- `shell/parser/src/parser/print_cmd.rs`.

Verification. Run `npm run test:rust`, parser API and bounded-printer tests, `npm run compat:shell`, and the substitution fuzz negative controls. Record any parser source change in the provenance manifest in that owning change.

<a id="parser-parameters"></a>

### Unify parser parameter and word operands

Starting evidence contains 22 exact and 1 structural occurrences.

Extract repeated parameter operator selection, name/index scanning, quoted-operand scanning, and conditional token parsing in parser/mod.rs and lexer.rs. Keep quoting and empty-operand semantics distinct.

The paths are owned parser code with local Bash fixes. The required provenance update is protected here, and deduplication must not erase the different quoting contexts or work-budget behavior.

Affected paths:

- `shell/parser/src/parser/mod.rs`.

Verification. Run `npm run test:rust`, parser API and bounded-printer tests, `npm run compat:shell`, and the substitution fuzz negative controls. Record any parser source change in the provenance manifest in that owning change.

<a id="parser-redirects"></a>

### Unify parser redirection branches

Starting evidence contains 15 exact and 0 structural occurrences.

Extract redirection target consumption and descriptor-duplication construction used by both simple commands and compound-command suffixes. Keep fd-variable and append distinctions explicit.

Completed on December 2, 2026: a `RedirectOperator` table maps each redirection token to its descriptor, kind, target form and whether a `{name}` word may name the descriptor, and `parse_simple_redirect` is the one constructor for simple commands and compound-command suffixes. `&>>` goes through `parse_append_both` in both. This fixed two bugs in the suffix copy: a missing or unparsable target was silently dropped (`{ :; } >` parsed; Bash reports `syntax error near unexpected token 'newline'`), and a target that ran out of parser fuel lost its redirection instead of failing. Targets read through that table now use Bash's error text: a missing word reports the token found instead of `expected word`, and an unterminated quote, backtick, `${` or substitution reports `unexpected EOF while looking for matching` with the innermost open delimiter, which the lexer records while reading. Input ending inside `((`, `for ((` or a `<(`/`>(` here-document delimiter reports the same error, also inside an open substitution body (`{ :; } > <( ((` exits 2, as in Bash, rather than 127). Over the 43,853-script corpus, 59,176 changed truncated-prefix errors now match `bash -n` (GNU Bash 5.3), and none that matched before differs now. 745 changed prefixes still differ from Bash, as they did on the previous parser: Bash reports an earlier syntax error inside a `$(` body that this parser reads lazily, prints a here-document warning first, or expands an alias. 15 prefixes end in `${` inside arithmetic, which Bash 5.3 reads as the start of a `${ command; }` substitution. Other known differences, unchanged: here-document operators and `&>>` have their own handlers (`echo <<` still reports `expected delimiter after <<`), `echo > 2>&1` names the combined token `2>&1` where Bash names `2`, a target missing after an escaped newline still differs, and `x=(a "b` still parses. Removed the 15 exact `parser-redirects` fingerprints with a `shellParser` provenance entry.

Affected paths:

- `shell/parser/src/parser/mod.rs`.

Verification. Run `npm run test:rust`, parser API and bounded-printer tests, `npm run compat:shell`, and the substitution fuzz negative controls. Record any parser source change in the provenance manifest in that owning change.

<a id="parser-loops"></a>

### Unify parser loop and function bodies

Starting evidence contains 4 exact and 1 structural occurrences.

Share while/until body parsing, for/select setup, and function-body finishing with explicit syntax kind and diagnostic inputs.

Completed on December 2, 2026: `while` and `until` share `parse_condition_loop`, which takes the keyword for its empty-condition and empty-body errors; `for` and `select` share `expect_loop_variable` (with each loop's own error), `parse_list_loop_body` and `parse_in_list`, where only `for` admits process substitutions; both function forms end in `finish_function`. Error text and depth bookkeeping are unchanged. Removed exact `17c1a89875ab49e6`, `73e799a8fa60c6c8`, `9059a1921c09f596`, `f7329072f3d906f0`, structural `348c850d1b702d73`, and the shared in-list clone `fa7e901225ee500f` from the parameter group.

Affected paths:

- `shell/parser/src/parser/mod.rs`.

Verification. Run `npm run test:rust`, parser API and bounded-printer tests, `npm run compat:shell`, and the substitution fuzz negative controls. Record any parser source change in the provenance manifest in that owning change.

<a id="engine-scopes"></a>

### Share evaluation context and parse limit construction

Starting evidence contains 0 exact and 4 structural occurrences.

Consolidate reset/descend scope constructors, storage admission, and generated-word limit arithmetic without merging distinct syntax entry points.

exec.rs and interpreter.rs share context ownership with the shell migration. The parser-wrapper pairs are structural similarities with different parser entry points and need characterization before changing their interface.

Affected paths:

- `shell/engine/src/exec.rs`.
- `shell/engine/src/interpreter.rs`.
- `shell/engine/src/parse.rs`.

Verification. Run `npm run test:rust`, `LAYERS_BASE_REF=$(git rev-parse origin/main) npm run check:layers`, and `npm run compat:shell`. Exercise cancellation, allocation limits, and rollback cases for the changed helper.
