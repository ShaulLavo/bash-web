# Descriptor reopening

Redirects, input-only command substitution, `.` and `source`, and startup script files open direct logical descriptor aliases against the shell's `FdTable`.
The shell validates the original pathname through `FileSystem::open_cooperative` before reopening the retained `Endpoint`.
Private WASI descriptor numbers are separate from shell logical descriptor numbers, and `<&` and `>&` remain descriptor duplication in `FdTable`.

## Direct alias validation and reopening

`Context::open_file` in `shell/engine/src/interpreter.rs` handles file opens for redirects, `shell/engine/src/interpreter/file_substitution.rs`, and `shell/engine/src/interpreter/source.rs`.
It calls `io::open_path` and `DescriptorOpen::open`, which `shell_engine` re-exports from `waffle_program_support::io`.

`io::descriptor_number` recognizes only direct absolute aliases:

- `/dev/stdin`, `/dev/stdout`, and `/dev/stderr`, which map to logical descriptors `0`, `1`, and `2`.
- `/dev/fd/N` and `/proc/self/fd/N`, where `N` consists only of ASCII digits that parse as `u32`.

Repeated slashes and interior `.` components before the final segment are allowed, such as `/dev//fd/3` or `/proc/self/./fd/3`.
Paths longer than `MAX_PATH_BYTES`, 4,096 bytes, return `None`.
Paths with a leading `+` on `N`, paths containing `..`, and paths ending in `/`, `/.`, or `/..` also return `None`.

When `io::open_path` matches a direct alias, it looks up the logical number in `FdTable`.
A closed or unopened logical descriptor returns `IoError::NotFound` before any host call.
An open logical descriptor returns `DescriptorOpen::Alias` with the original path, the logical number, and the retained `Endpoint`.

`DescriptorOpen::open` clears `create` on `OpenOptions` and calls `FileSystem::open_cooperative` with `expected_alias = Some(logical)`.
It calls `Endpoint::reopen` on the retained endpoint only when `open_cooperative` returns `CooperativeOpen::Alias(verified)` with `verified == logical`.
Any other result returns `IoError::BadDescriptor`.

On WASI, `shell_engine::runtime::WasiAbi` delegates `open_cooperative` and `reopen_alias` to `waffle_program_support::runtime::WasiAbi`:

1. `WasiAbi::open_cooperative` invokes `runtime_fs.path_open_cooperative` on the cached `/` preopen with `expected = logical` and zeroed `oflags`, `rights`, and `fdflags`. Waffle validates the original components against the real tree. It checks root preopen rights, real ancestor search permissions, absence of symlink expansion, absence of a trailing slash, and equality with `expectedAlias`. On match, it returns `[1, logical]` without consulting the guest descriptor table for the alias target.
2. `RuntimeEndpoint::reopen` invokes `runtime_fs.fd_reopen_alias` on the retained host descriptor. `WasiAbi::reopen_alias` rejects `create` and invalid flag combinations, queries `fd_kind`, requests seek and tell rights only for `DescriptorKind::Regular`, and passes `O_TRUNC` and `FDFLAG_APPEND` when requested. Stream opens request read, write, stat, and poll rights only.
3. Waffle checks the live `/` preopen and current inode permissions. Regular host files reopen the same inode at offset zero with independent flags and intersected capability rights. Pipes, terminals, sockets, and directories receive a new binding to the same open description.

For non-alias paths, `DescriptorOpen::open` calls `FileSystem::open`, which calls `open_cooperative` with `expected_alias = None`.
On WASI, that call passes `expected = -1` to `runtime_fs.path_open_cooperative` with `O_CREAT`, `O_TRUNC`, `FDFLAG_APPEND`, and regular seekable rights.

## Refusal of indirect alias traversal

Paths that reach a virtual descriptor name only through `..` or a symbolic link are not matched by `io::descriptor_number`.
They enter `FileSystem::open_cooperative` with `expected_alias = None`, which passes `expected = -1` on WASI.

Waffle's `resolveCooperative` walks the real filesystem components and refuses any virtual descriptor alias reached through `..`, through symlink expansion, or without a matching `expectedAlias`.
That refusal returns `ENOTCAPABLE`, errno 76, which `waffle_program_support::runtime::io_error` maps to `IoError::BadDescriptor`.
Missing ancestors fail with `ENOENT`, errno 44, and a trailing slash or extra path segment after an alias fails with `ENOTDIR`, errno 54.
If a filesystem does not provide `resolveCooperative`, `runtime_fs.path_open_cooperative` fails closed with `ENOTSUP`, errno 58, rather than falling back to plain `path_open`.

Native `MemoryFs::open_cooperative_with_policy` applies the same rule.
It returns `CooperativeOpen::Alias(expected)` only when both the resolved path and the original path parse to `Some(expected)` through `descriptor_number`.
Any alias reached with `expected_alias = None` fails with `IoError::BadDescriptor`.

## Path and component preservation

`shell/engine/src/state.rs` prepares file-open paths with `filesystem_path` instead of lexical collapsing.
Absolute and empty paths remain untouched, and relative paths join to `cwd` with one `/`.
`waffle_program_support::path::join_cwd` applies the same rule in utilities.

Because original components reach the filesystem intact:

- `..` traverses after symbolic link resolution rather than collapsing lexically.
- Missing or non-directory intermediate components before `..` fail instead of disappearing.
- Trailing slashes on regular files or descriptor aliases fail with `IoError::NotDirectory`.
- Repeated slashes and interior `.` segments in direct descriptor aliases remain intact for host validation.

In `shell/engine/src/compat.rs`, `ReadOnlyMount` wraps `MemoryFs` through `open_cooperative_with_policy`.
It enforces search-denied directories during traversal and records read-only mount origins so mutating opens and descriptor reopens fail with `IoError::Runtime(69)`, WASI `EROFS`.

## Retained local boundary and test predicates

`Endpoint::reopen` handles local descriptions without adding snapshots or changing `HostEndpoint` defaults:

- Native `MemoryFs` files open a new description on the same inode at offset zero with independent `OpenOptions` and preserved read-only origin.
- Native pipes duplicate the local pipe description.
- `Capture`, `Null`, and `Bytes` endpoints return `self.clone()`.
- An opaque `HostEndpoint` that does not override `reopen` returns `IoError::Unsupported`.

An unexported `Bytes` buffer for a here-document or here-string shares its cursor across reopens.
After child export, the buffer routes reads and `runtime_fd` through a retained host pipe, and reopening shares that pipe.
Neither state provides Bash's large here-input regular-file reopening behavior.

`test`, `[`, and `[[ ]]` in `shell/engine/src/builtins/test.rs` check `io::descriptor_number` on the raw operand before falling back to `FileSystem::stat`.
Open logical descriptors return true for `-a` and `-e`, inspect `DescriptorKind::Pipe` for `-p`, and return status `2` for other unary predicates and binary file comparisons `-nt`, `-ot`, and `-ef`.
Closed logical descriptors return false.
Virtual symlink and stat metadata parity on descriptor paths are not claimed.
Regular-file permission predicates read Waffle's four-word `runtime_fs.path_permissions_get` record, documented in [file permission predicates](file-permissions.md).

## Native utilities and standalone FreeBSD grep

Cooperative utilities in `waffle-coreutils` use the same `waffle-program-support` types as the shell.
`cat` and `tail` join relative operands with `waffle_program_support::path::join_cwd` and open them through `open_path` and `DescriptorOpen::open` on `Context.filesystem`.
`mkdir` creates namespace directories through `FileSystem::mkdir`, and `seq` reads no file operands.
`shell/compat-fixtures/src/family.rs` registers `cat`, `mkdir`, `seq`, and `tail` on `InProcessHost` using the shared `FileSystem` and `FdTable` types directly.
`waffle-grep` is no longer linked into `shell-compat-fixtures`.

Standalone FreeBSD `grep` uses a separate host contract.
It does not import `runtime_fs.path_open_cooperative` or `runtime_fs.fd_reopen_alias`.
Instead, it links against Waffle's patched `wasi-libc` and opens operands through standard WASI Preview 1 `path_open`, importing only `wasi_snapshot_preview1.*` functions and `runtime_proc.cwd`.

Under standard WASI Preview 1 `path_open`, Waffle resolves `/dev/fd/N`, `/proc/self/fd/N`, `/dev/stdin`, `/dev/stdout`, and `/dev/stderr` against the child process's own WASI descriptor table.
That table holds only the descriptors that the shell bound at spawn, with preopens placed separately.
Unbound or closed descriptors fail with `ENOENT`.
FreeBSD `grep` prints its diagnostic, exits `2`, and continues remaining operands.
A `-q` match takes priority over earlier file errors, and cancellation status `130` and broken-pipe status `141` remain intact.

Two distinct FreeBSD `grep` binaries share this Preview 1 contract:

- The published `@waffle-os/base` `0.0.24` release pinned in `package.json` pulls in `@waffle-os/grep` `0.0.24`, which ships `node_modules/@waffle-os/grep/dist/grep.wasm`. `wafflePrograms.guests.grep` in `sources.lock.json` verifies that 125,493-byte optimized, name-stripped binary from Waffle commit `f5ad810702aa7193d32e941572ef78b89a5650c3` with SHA-256 `adab758d75e84a1791a3ba9e0e1fa88813abc2e4592ac92f04272833242dfd4a`. Its symbol proof records only standard `wasi-libc` symbols and zero `waffle_program_support::runtime::wasi::*` symbols.
- `npm run build:test-grep` builds bash-web's compatibility-test fixture `freebsd-grep.wasm` separately from Waffle's `packages/grep` at the `waffle-program-support` Git pin in `shell/Cargo.toml`, commit `64829ba1378a210aa564dd93d4c5d8897d2cebfd`. That fixture keeps the linked guest before release optimization and name stripping, as documented in [Grep](grep.md).

## Manifests, storage, and verification

Repository manifests own the selected runtime, family, and Rust build inputs:

- `package.json` pins `@waffle-os/runtime` in `devDependencies`, requires `"@waffle-os/runtime": "*"` in `peerDependencies`, pins the published `@waffle-os/*` family packages in `dependencies`, and declares `waffleHostInterface`.
- `sources.lock.json` records the selected runtime archive digest under `waffle`, the required `waffle.hostInterface`, the published program-family digests under `wafflePrograms`, and the patched `wasi-libc` inputs under `wasiLibc`.
- `shell/engine/Cargo.toml` and `shell/compat-fixtures/Cargo.toml`, locked by `shell/Cargo.lock`, pin the `waffle-program-support` and `waffle-coreutils` Git revisions used by `shell-engine`, `shell-compat-fixtures`, and `scripts/build/build-test-grep.ts`.

No Waffle runtime source tree is vendored.
The external ABI contract is Waffle's `docs/host-abi.md`, `docs/vfs.md`, and `docs/permissions.md` at the selected revision.

The standalone browser page borrows one application-created Waffle runtime and does not enable localhost networking, shared workers, local publication, or cross-page guards.
Outside test mode it always opens IndexedDB and ignores any `?storage=` selector. In test mode `?storage=opfs` selects OPFS, an internal test option, and any other value opens IndexedDB.
A workspace in the format Waffle used before diskfs fails with `UNSUPPORTED_FORMAT` through the visible startup error and Restart without deleting data.
Readiness, Restart, cancellation, and disposal contracts are unchanged, and disposal rejects a save that completes afterward.

Run these checks from the repository root:

```sh
npm run test:rust
npm run build:shell
npm run build:node-harness
node --test scripts/replay/runtime/test-own-shell-descriptors.ts scripts/replay/runtime/test-own-shell-permissions.ts
npm run build:test-grep
node --test scripts/replay/test-own-shell-freebsd-grep.ts
```

`npm run test:shell:scoreboard` discovers and runs all three replay suites.
`tests/runtime-shell.spec.ts` covers browser shared terminals, repeated-separator logical alias reopening, refusal of aliases reached through parent traversal, and symlink, `..`, and trailing-slash preservation.

## Historical measurement receipt

The receipt below records the initial production-Waffle descriptor-reopening adoption at the historical pin Waffle `0.0.63`, commit `c4111d15f28bd1db9e5c2ef5d08c6ff1e6477289`, and bash-web source `d7009e1afbdc06cd29ebb52dc78c97a2326154e3`.

- Full compatibility replay covered all 9,221 records with zero score change. Oils stayed at 1,154 of 1,682 scored, Brush at 1,120 of 1,888, and Bashkit at 1,554 of 2,222. The gained, lost, and newly failing lists were empty. See [the receipt](evidence/waffle-descriptor-reopening.json) and [Bash compatibility](bash-compatibility.md) for the replay command.
- The frozen inventory contained 16 descriptor-path cases. Ten passed, four were excluded command-dependent cases, and two failed for unrelated reasons at that revision: `oils:redirect:543` for `{var}` redirects and `brush-suite:builtins/dot:8` before the `.` builtin existed.
- Integrated suites at that historical source recorded 1,438 native tests, 1,418 WASI tests, 154 production controls, 710 scoreboard tests, 105 CI tests, and 145 runtime unit tests. Chromium and Firefox passed 234 browser cases with 16 skipped, the 8 short and large here-input observations were unchanged, and engine layers had 0 violations across 42 production and 30 test-only edges.

Large here-input regular-file reopening parity remains open while local `Bytes` buffers keep their current boundary.
