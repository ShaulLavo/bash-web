# Code quality gates

Use Node 26.12.1, the checked-in Rust 1.98.1 toolchain, and locked dependencies:

```sh
bun install --frozen-lockfile --ignore-scripts
export CARGO_TARGET_DIR="$PWD/.build/quality"
cargo install cargo-machete --version 0.9.2 --locked --root .build/quality-tools
npm run quality
```

`quality` prepares the pinned Ghostty source and Waffle worker, checks the immutable
peer/development/lockfile package identity and worker assets, then runs formatting,
lint, types, unused-code analysis, both duplicate scans, gate failure probes, and Rust
checks. CI runs `quality:js` once and `check:rust` in the shared native producer.
Native workspace tests run once in that producer. The local `quality` command
also runs them; CI uses `quality:js` and does not repeat them.
Existing architecture, native/WASI, browser, and frozen compatibility jobs remain
separate blocking checks. Set `BASH_WEB_TEST_PORT` for a browser test run in a
parallel worktree. Its default remains 4198, and Playwright never reuses an
existing server.

## Coverage

- Oxlint 1.88.0 checks all authored JS/TS in `src`, `scripts`, and `tests`, plus the
  Vite and Playwright configs. Correctness diagnostics and warnings fail the gate.
  Explicit `any`, unused variables, debugger, eval, loose equality, nested ternaries,
  `else` / `else if` after `return`, and unqualified browser-global `name` are errors.
  Maximum control-block depth is 3 and modified cyclomatic complexity is 30. Only the
  17 pre-existing diagnostics in the 7 frozen-fingerprint fuzzer drivers are baselined
  by exact location in `quality/lint-baseline.json` (`scripts/ci/check-lint.ts`), verified
  shrink-only against the immutable comparison commit (`LINT_BASE_REF`, or in GitHub
  Actions the push event `before` SHA / `LAYERS_BASE_REF` on pushes and `HEAD^` on PRs
  and manual dispatches, and `origin/main` locally), so any added violation fails even
  inside those files and stale entries fail until removed.
  These are lint limits, not a Rust parser or a proof of every language's nesting depth.
- TypeScript 7.0.2 uses `strict` for application code, tests, configs, and every
  authored TypeScript script. Imported JavaScript supplies inferred API types;
  JavaScript bodies are linted rather than migrated wholesale to checked JS.
- Knip 6.41.0 checks files, exports, types, and dependencies. Package exports, HTML,
  config plugins, and package scripts supply real roots. The runtime test driver's
  discovered test patterns and compatibility worker are explicit dynamic roots.
  The pinned Ghostty alias and its Hotkeys dependency live outside this graph.
  The duplicate and lint drivers launch jscpd and oxlint by executable path. These
  dependency exceptions are documented in `.knip.jsonc`; configuration hints fail the gate.
- Rust uses `shell/Cargo.toml`, including the owned, patched Bashkit-derived parser.
  Its local changes remain recorded in `sources.lock.json`. `cargo fmt --all`,
  locked host and `wasm32-wasip1` workspace/all-target Clippy with `-D warnings`, locked workspace tests,
  and cargo-machete 0.9.2 with offline metadata are blocking. No warning allowances
  hide parser or engine code. Downloaded upstream sources, build output, and
  dependencies are not lint targets.

## Duplicate baselines

jscpd 5.4.1 runs two scans with a 5-line/50-token minimum:

| Scan                                         | Coverage                                                   | Policy        |
| -------------------------------------------- | ---------------------------------------------------------- | ------------- |
| Exact, mild tokens                           | JS, TS, TSX, Rust under `src`, `scripts`, `shell`, `tests` | No new clones |
| Structural, `--similarity 0.8`, 20 AST nodes | Rust under `shell`                                         | No new clones |

Both scans use `--fail-on-new-clones 0` and `--fail-on-empty`. There is no percentage
allowance or automatic baseline rewrite. Exact scanning includes tests. jscpd's
structural mode omits test files by design, but still sees inline Rust test modules.
Only generated fixture data and Cargo target directories are excluded from these
source roots. The parser is included in both scans, not treated as untouched vendor
code. Baselines are in `quality/duplicates-*.json`.

Every baseline fingerprint has a nonempty one-line reason. Reasons identify
upstream code, generated code, a fixture, a deferred production clone with an
exact Approved removal item, or, in the structural baseline only, independent code
that only matches the detector's shape (unrelated types or data with nothing to
share). An exact clone can never be independent. Missing reasons, unknown categories, and missing
plan items fail before detection. Production duplicates are not fixture exceptions.
The current inventory has 138 exact fixture occurrences and 172 exact plus 12
structural production occurrences awaiting their grouped removal items.

Both the normal check and the recorder reject any fingerprint count above the
comparison commit. Local checks use `origin/main`. GitHub Actions uses `HEAD^`,
the tested merge's base parent or the previous main commit. The quality job fetches
two commits so that parent is available. `DUPLICATES_BASE_REF` selects an explicit
comparison commit when needed.

To inspect every clone and then remove obsolete allowances:

```sh
node scripts/ci/check-duplicates.ts --report /work/tmp/bash-web-duplicates.json
node scripts/ci/check-duplicates.ts --record
npm run check:duplicates
```

The report lists both source ranges, the fingerprint, and the reviewed disposition
for every occurrence. Deferred production work is counted separately from fixtures.
The recorder only deletes fingerprints or lowers multiplicities after both scans
pass. It never admits a new clone or invents a reason. Include the before and after
counts in the PR. Do not rewrite the baseline to hide a finding.

`npm run test:quality-gates` proves valid controls pass and debugger, ambient `name`,
type errors, unused files, new exact clones, new structural Rust clones, missing or blank reasons, baseline
growth, and empty scans fail. Probes use isolated `.scratch/quality-probe-*` projects and remove them
in `finally`, including on assertion failure. No services or deployments are created.

Fuzzer source edits refresh only source-identity metadata. Frozen case definitions,
Bash observations, seeds, counts, and output bytes must remain unchanged. Fixture
validators and frozen-payload hashes continue to enforce those observations.

## Typechecking host and browser code

`npm run typecheck` uses the installed TypeScript CLI to list every root in the existing project. It checks browser and Node roots with the original DOM types, and the explicit Bun host roots in `tsconfig.bun.json` with Bun types. Every root belongs to one check. A Bun root outside the complete project is an error. Imported dependencies remain checked by TypeScript in each environment.

`npm run typecheck:browser` also checks all production source with `tsconfig.browser.json`, without Bun ambient overloads. The strict prompt-consumer check remains independent. A Bun-host pass cannot hide a browser-only diagnostic. Neither check filters diagnostics or adds a source exclusion.

The original prompt-status receipt assertion lives once in `tests/helpers/prompt-status-receipts.ts`. Both the desktop spec and native adapter call that exact matcher. Its regression control checks the original assertion bytes, all five values, and the unchanged ESM proof rather than grandfathering a duplicate.
