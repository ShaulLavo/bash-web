# Status and limits

> **Historical snapshot.** The sections below record bash-web at commit `a745a96` and stay here for historical reference. Several facts have changed since then:
>
> - **Publishing and Waffle pins.** `package.json` is not private. `.github/workflows/release.yml` publishes `bash-web` to npm and pushes `bash-web@<version>` tags. `package.json` sets `"waffle": "*"` in `peerDependencies`, declares `waffleHostInterface`, and pins the runtime in `devDependencies` alongside `sources.lock.json`. See [Waffle host compatibility](waffle-host-interface.md).
> - **Browsers in CI.** `playwright.config.ts` and `.github/workflows/ci.yml` run Chromium, Firefox, and WebKit. See [CI inputs and job ownership](ci.md).
> - **Compatibility floor.** `docs/evidence/own-shell-baseline.json` stays frozen at `a745a96`. CI enforces an accumulated current-main passing floor in workflow artifacts instead of committing static baseline snapshots. See [Landing checks](landing-infrastructure.md) or run `npm run compat:shell` locally.
> - **Feature coverage.** Several items in the `a745a96` gap table now work, including `printf` floating-point conversions in [printf floating conversions](printf-float.md), runtime-backed `$$` and `BASHPID` in [Shell PID and self-signals](self-signals.md), `mapfile` and `readarray` without `-C` callbacks in [mapfile](mapfile.md), and `read -t` with `TMOUT` in [read](read.md#read-timeouts). Check the feature pages in [docs/README.md](README.md#builtin-and-feature-behavior) for current behavior.
> - **External commands.** External programs ship in Waffle's `waffle-base` family packages declared in `package.json`, not in bash-web. See [Install program families](guides/install-utilities.md).

bash-web is experimental and pre-1.0. The package version is `0.0.x`, `package.json` marks it `"private": true`, it is not on npm, and the repository has no releases or tags. Use it from a checkout. Any commit can change the API.

## Platforms

- **Native engine build and tests** (`npm run test:rust`): run on macOS arm64 (1,657 tests passed at `a745a96`) and Linux (CI, `ubuntu-latest`). Windows is not verified.
- **WASI guests, size reports, frozen score replay:** run on Linux (CI). macOS and Windows are not verified. Set `WASI_SDK_PATH` to your wasi-sdk 34.0 directory, because the default in `scripts/wasi-build.ts` fits only one Linux layout. The the libc rebuild needs `setsid`, `flock`, and GNU `timeout`.
- **Browser embedding:** Chromium and Firefox through Playwright in CI. Safari is not verified, and Chromium and Firefox results say nothing about it.
- **Browser requirements:** a secure context, cross-origin isolation because the terminal uses `SharedArrayBuffer`, and WASM served as `application/wasm`.
- **Demo terminal renderer:** WebGPU, with a Canvas fallback when WebGPU exposes no adapter.
- **JavaScript tooling:** Node `>=26.12.1` ([install](development.md#prerequisites)), because scripts such as `npm run check:layers` run `.ts` files directly. Older Node is not verified.

`npm run test:rust` also runs `cargo fmt --check` and the parser provenance check. The CI jobs are listed in [CI inputs and job ownership](ci.md).

## Compatibility with bash

The oracle is GNU Bash 5.3.15. A case passes when stdout bytes and exit status match. stderr is recorded but not scored. Each case runs in a fresh shell with a 10-second timeout. Only builtins-only cases are scored. Cases that need external commands, interactive input, job control, or other excluded features are skipped.

CI compares every pass against a committed baseline and fails any change that stops a passing case from passing. The baseline records these passes:

| Corpus | Scored cases | Passes | Pass rate |
| ------ | -----------: | -----: | --------: |
| Oils spec tests | 1,682 | 1,315 | 78.2% |
| Brush suite | 1,888 | 1,391 | 73.7% |
| Bashkit suite | 2,222 | 1,763 | 79.3% |

The Brush and Bashkit suites are test suites from those two projects. `brush-suite` and `bashkit-suite` below name the same corpora. The Brush and Bashkit totals are one lower than the historical study's 1,889 and 2,223 ([why](bash-compatibility.md#current-score)).

Print these numbers from the committed baseline:

```sh
jq -r '.counts | to_entries[] | "\(.key) \(.value.passed)/\(.value.total - .value.skipped)"' docs/evidence/own-shell-baseline.json
```

```text
oils 1315/1682
brush-suite 1391/1888
bashkit-suite 1763/2222
```

The baseline is a floor, not a fresh measurement. `npm run compat:shell` replays the shell against the frozen oracle and needs the WASI build ([Development](development.md#replay-the-compatibility-score)). The method, the corpora, and each score change are in [Bash compatibility](bash-compatibility.md).

Pass counts by Oils category, from the same file:

| Oils category | Scored | Passes | Rate |
| ------------- | -----: | -----: | ---: |
| Brace expansion | 53 | 53 | 100.0% |
| Command substitution and subshells | 25 | 25 | 100.0% |
| Grammar, functions and control flow | 180 | 171 | 95.0% |
| Conditionals, test, `[[ ]]` and case | 146 | 135 | 92.5% |
| Pipelines | 12 | 11 | 91.7% |
| Other builtins (cd, eval, source, type, alias...) | 155 | 142 | 91.6% |
| Here-docs and redirects | 44 | 40 | 90.9% |
| Quoting and word splitting | 73 | 66 | 90.4% |
| echo, printf, read, mapfile, getopts | 147 | 127 | 86.4% |
| Globbing and extglob | 76 | 61 | 80.3% |
| Arithmetic | 116 | 87 | 75.0% |
| Parameter expansion | 173 | 119 | 68.8% |
| Real-world idioms | 82 | 53 | 64.6% |
| errexit, options and traps | 164 | 103 | 62.8% |
| Assignment, scope and special vars | 109 | 67 | 61.5% |
| Arrays and assoc arrays | 127 | 55 | 43.3% |

## Not supported yet

Observed at commit `a745a96` with the native `shell-engine`. Each row is a one-line script you can pass to `shell-engine -c`. The last column is what GNU Bash 5 does.

| Feature | Try | What happens | Bash |
| ------- | --- | ------------ | ---- |
| Associative arrays | `declare -A m=([x]=1 [y]=2); echo ${m[x]} ${#m[@]}` | prints `0` | prints `1 2` |
| `mapfile -C` callbacks | `mapfile -C : -c 1 a <<< x` | callbacks are not supported, status 2 | runs the callback and reads the array |
| Array elements in arithmetic | `arr=(1 2 3); echo $(( arr[0] + arr[2] ))` | status 2, no output | prints `4` |
| `printf` floating point | `printf "%5.2f\n" 3.14159` | `unsupported format conversion`, status 2 | prints ` 3.14` |
| Traps running | `trap "echo bye" EXIT; echo hi` | prints `hi` only. `trap` stores and prints bindings, and no event runs one. | prints `hi` then `bye` |
| `coproc` | `coproc true` | status 2 | runs |
| `$$`, `BASHPID`, `RANDOM`, `SECONDS` | `echo "[$$] [$BASHPID] [$RANDOM] [$SECONDS]"` | empty values | numbers |

The feature pages list more gaps. Each page ends with what it leaves out: [printf](printf-options.md), [read](read.md), [indexed arrays](indexed-arrays.md), [traps](trap-registration.md), and [completion](completion.md). `[[ =~ ]]` works only in `C`, `POSIX`, `C.UTF-8`, and `C.utf8` locales and returns status 2 elsewhere. The browser host sets `LANG=C.UTF-8`.

## Limits

Defaults from `Limits::default()` in `shell/engine/src/interpreter.rs` and the guest's link settings. Exceeding a limit fails the command with an explicit status, never a silent truncation.

| Limit | Value |
| ----- | ----- |
| Script source per invocation | 256 KiB |
| Expanded command words | 1 MiB, at most 65,536 words |
| Pipeline stages | 128 |
| Retained shell jobs | 128 |
| `read` line | 64 KiB |
| Live execution memory per session | 100,000,000 bytes |
| Nested `eval` readers | 16 |
| Nested execution levels | 256 |
| WASM linear memory, per guest | 256 MiB maximum |
| Terminal rings in the browser | 64 KiB input, 256 KiB output |
| Pipe capacity in the browser runtime | 64 KiB |
| Process directory slots per root | 1,024 |

[Async shell core](shell-engine.md#explicit-bounds) explains each bound. The GitHub Actions job summary compares the WASI core, utilities and prompt bundles with the pull request merge base. The shell measurements omit the Wasm name section because Rust includes checkout-dependent symbol hashes there. `npm run test:shell:wasi` prints local WASI sizes, and `npm run test:prompt:size` measures the prompt bundle.

## Browser integration gaps

- bash-web ships no Bun guest and has no Bun dependency. Four Bun-specific browser tests are skipped until the external package publishes its API, and three more carry known-failure annotations. See [Pending external-program coverage](browser-runtime.md#pending-external-program-coverage).
- `shell.dispose()` joins the cleanup of workers the shell adapter started. It does not guarantee that descendants started through a foreign adapter have stopped.
- A foreign Waffle adapter's terminal writes can be dropped when the output ring is full. The loss shows in `droppedTerminalBytes` and a console error. It is counted, not prevented.
- `runtimeSnapshot().roots[].pipes` counts pipes the shell root requested, not those of nested shells.

## Published packages and releases

There are none. Install instructions elsewhere in these docs mean building from source. The three pinned external inputs are Waffle (a Git commit in `peerDependencies`), the Ghostty WebGPU terminal source, and wasi-sdk 34.0. `sources.lock.json` records the pins and checksums.
