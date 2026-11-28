# Grep

`grep` is an external WASI Preview 1 program. Both the published program-family release and bash-web's compatibility-test fixture run FreeBSD `grep` `2.6.0-FreeBSD` under the BSD-2-Clause license, not the earlier cooperative Rust guest.

## Published `@waffle-os/grep` package

Browser builds and applications use the published `0.0.24` program-family release pinned in `package.json` and `wafflePrograms` in `sources.lock.json`. `package.json` pins `@waffle-os/base` `0.0.24`, which pulls in `@waffle-os/grep` `0.0.24`. That package registers `/usr/bin/grep` and `/bin/grep` from `node_modules/@waffle-os/grep/dist/grep.wasm`.

The installed package metadata and lockfile proof confirm that the published `0.0.24` guest is FreeBSD `grep` built for WASI Preview 1:

- `node_modules/@waffle-os/grep/sources.lock.json` and `node_modules/@waffle-os/grep/build-recipe.json` pin FreeBSD `usr.bin/grep` `2.6.0-FreeBSD` from `freebsd/freebsd-src` branch `releng/14.2`, commit `16a79708d089423ec0c3d32f25e7ca97ae58e97b`. Waffle compiles it for `wasm32-wasip1` against Waffle's patched `wasi-libc` sysroot at revision `2e6fb9d8ee0c` with `wasi-sdk` `34.0` and `patches/freebsd-grep-wasi.patch`.
- `node_modules/@waffle-os/grep/dist/grep-program.json` records the Binaryen optimization and name-stripping pass from program-release commit `f5ad810702aa7193d32e941572ef78b89a5650c3`. That pass produces the 125,493-byte `dist/grep.wasm` with SHA-256 `adab758d75e84a1791a3ba9e0e1fa88813abc2e4592ac92f04272833242dfd4a` from the pre-strip named output `8f35bc6634235a5bf6c1517d816cd80a03d60313ccf56773a8eb05d4ba70a37c`.
- `wafflePrograms.guests.grep` in `sources.lock.json` verifies those same `sha256` and `namedSha256` digests against the `programs-v0.0.24/program-release.json` release manifest. Its verified symbol table lists standard `wasi-libc` functions such as `__wasi_fd_*`, `__wasilibc_nocwd_openat_nomode`, `__wasilibc_nocwd_fstatat`, `__wasilibc_find_relpath_alloc`, `__wasilibc_populate_preopens`, and `__wasilibc_find_relpath`, with no `waffle_program_support::runtime::wasi::*` symbols.
- `node_modules/@waffle-os/grep/dist/grep.wasm` imports only `wasi_snapshot_preview1.*` functions, including `path_open`, plus `runtime_proc.cwd`. It does not import `runtime_fs.path_open_cooperative` or `runtime_fs.fd_reopen_alias`.
- Workspace build and verification scripts resolve `@waffle-os/base` and `@waffle-os/grep` through `scripts/build/family-assets.ts`, which marks only `cat`, `mkdir`, `seq`, and `tail` as cooperative families.

## Compatibility-test fixture

Compatibility tests do not run `node_modules/@waffle-os/grep/dist/grep.wasm`. Instead, bash-web builds a separate `freebsd-grep.wasm` fixture from the Waffle Git pin that `waffle-program-support` declares in `shell/Cargo.toml`, commit `64829ba1378a210aa564dd93d4c5d8897d2cebfd`. That local fixture tracks the shell's exact Waffle Rust pin. It keeps the linked guest before release Binaryen optimization and name stripping, whereas `@waffle-os/grep` `0.0.24` ships the optimized, name-stripped release artifact.

Run these commands from the repository root to build the Node runtime bundle, the shell guest, and the compatibility-test `freebsd-grep.wasm` fixture, then run the replay suite through the installed Waffle runtime:

```sh
npm run build:node-harness
npm run build:shell
npm run build:test-grep
node --test scripts/replay/test-own-shell-freebsd-grep.ts
```

`npm run build:test-grep` runs `scripts/build/build-test-grep.ts`. That script queries `shell/Cargo.toml` through `cargo metadata --locked` to locate the exact Waffle Git pin used by `waffle-program-support`. It exports `package.json`, `tools`, `packages/grep`, and Waffle's patched `wasi-libc` build inputs from that checkout, reuses the `.build/wasi-libc` sysroot cache, and calls `packages/grep/scripts/build-grep.ts`. It writes the verified `grep.wasm` output to `.build/shell/wasm32-wasip1/release/freebsd-grep.wasm`, or under `CARGO_TARGET_DIR` if you set that variable.

`node --test scripts/replay/test-own-shell-freebsd-grep.ts` installs `freebsd-grep.wasm` as `grep` alongside `shell-runtime.wasm` and the installed `cat`, `seq`, and `wc` family binaries, then runs them through `@waffle-os/runtime`. The suite checks the FreeBSD version banner, every frozen control in `shell/compat-fixtures/tests/grep-usage-cases.json`, basic and extended anchors, and binary record bytes with `-aFn`. It also checks `/dev/fd` and `/proc/self/fd` reopening, multi-MiB pipe throughput, downstream closed-pipe status `141`, `--line-buffered` streaming, Ctrl-C interruption with status `130`, and `-q` early reader close.

`npm run test:shell:scoreboard` runs `npm run build:node-harness`, `npm run build:test-grep`, and `npm run test:shell:scoreboard:prebuilt`. The scoreboard runner discovers and executes `scripts/replay/test-own-shell-freebsd-grep.ts`.

## Historical Bashkit-era contract

The details below record the superseded Bashkit-era `waffle-grep` contract for provenance and for the earlier cooperative `grep` guest shipped before program-family release `0.0.24`.

`grep` was a cooperative WASI program in Waffle's `waffle-grep` family. Applications installed it through `waffle-base` on the same runtime passed to `createShell`. Installation did not fetch or compile the guest. The first invocation loaded the guest once, and disposal left the caller's runtime alive.

Supported options were `-n` line numbers, `-i` ignore case, `-v` invert, `-F` fixed strings, `-E` extended regular expressions, `-c` counts, `-q` quiet, `-H` always print filenames, and `-h` suppress filenames. The last `-H` or `-h` won. Callers could group options, and `--` ended option parsing.

```sh
printf 'TODO: one\nignore\nFIXME: two\n' | grep -n -e TODO -e FIXME
grep -Hin -F -e 'a+b' first.txt
grep -h -E -e '^warning:' -e '^error:' first.txt second.txt
```

`-e pattern` could repeat, consume a pattern beginning with `-`, or attach to a group such as `-nFeTODO`. With any `-e`, all ordinary operands were files. Newlines within a pattern separated alternatives, and an empty alternative selected every line before inversion. Without `-e`, the first ordinary operand was the pattern.

No file operands meant standard input, and `-` read standard input among other operands. Multiple operands printed filename prefixes, and forced standard-input prefixes used `(standard input)`. Counts were per operand, and a selected final unterminated record gained a newline. Status was 0 for a selected line, 1 for no selected lines, and 2 for an option, pattern, file, read, or output error. Quiet success took priority over earlier file errors. Cancellation and broken pipes kept shell statuses 130 and 141.

### Historical matcher, limits, and provenance

The matcher used the locked upstream Rust `regex` crate. The Bashkit-derived selection and original streaming descriptor adapter stayed in the `waffle-grep` family. Waffle's `packages/grep/provenance/grep.source.json` records the source and license receipt, and `sources.lock.json` keeps the historical Bashkit provenance under `shellAcceptanceUtilities`.

The shared limits were 4096 pattern bytes including separators between repeated `-e` arguments, a 256 KiB regex program and cache, a nesting limit of 64, and records of at most the smaller of the shell line limit and 64 KiB.

The historical implementation excluded recursive traversal, include and exclude filters, `-f`, long options, context, PCRE, backreferences, and complete GNU locale, BRE, and ERE parity. Ripgrep handled recursive searches. Input records preserved CR, NUL, and invalid UTF-8 instead of GNU binary-file classification.

Before this migration, `cargo test --locked --manifest-path shell/Cargo.toml -p shell-compat-fixtures --test streaming` checked shell-pipeline usage, streaming, cancellation, and closed-pipe regressions against the in-process `waffle-grep` family code. Its frozen controls were `shell/compat-fixtures/tests/grep-usage-cases.json`, byte-identical to Waffle's `packages/grep/tests/fixtures/grep-usage-cases.json`. Family installation, WASI, and browser acceptance used the tests and documentation in Waffle's `packages/grep` package. Those controls did not alter the frozen shell compatibility records.
