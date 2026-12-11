# Troubleshooting

Find your symptom. Each entry gives the cause and the fix.

## A command prints `command not found` and exits 127

The shell core has no external commands. `cat`, `grep`, `mkdir`, `seq`, and `tail` are separate programs, and any other program must be registered with the runtime.

```text
$ shell-engine -c 'seq 3'
/usr/bin/bash: seq: command not found
```

In a page, install the utility on the same runtime you pass to `createShell`: [Install utilities](guides/install-utilities.md). For another program, register it at an absolute path such as `/bin/tool`, and create its marker file first: [Browser integration](browser-runtime.md#optional-external-programs). The shell searches `PATH`, which defaults to `/bin` in the page.

## `[[ value =~ pattern ]]` exits 2 and prints nothing

The regular-expression matcher supports ASCII patterns and input in the `C`, `POSIX`, `C.UTF-8`, and `C.utf8` locales. In any other locale the test returns status 2. `LANG=en_US.UTF-8` is enough to trigger it.

```sh
LC_ALL=C.UTF-8 shell-engine -c '[[ abc =~ ^a.c$ ]] && echo match'
```

The browser host sets `LANG=C.UTF-8`. If you pass `env`, keep that setting. See [Regex groups](regex-groups.md).

## `SharedArrayBuffer is not defined`, or the shell never starts

The terminal bridge is a `SharedArrayBuffer`, and browsers expose it only to cross-origin isolated pages. Serve the page, the workers, and the WASM files with:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Check `self.crossOriginIsolated` in the console. It must be `true`. Any cross-origin asset on the page needs a matching `Cross-Origin-Resource-Policy` header or CORS. `npm run serve` sets the three headers for the demo. See [Browser integration](browser-runtime.md#serve-the-assets).

## `Shell executable fetch failed (404)`, or a compile error that mentions the magic word

`createShell` fetches `/programs/shell-engine.wasm` from the origin root. Two failures look alike. The file is missing and the server returns 404, or the server answers with an HTML fallback page, which the WASM compiler rejects. Serve the file at that URL, or pass `wasmUrl`. Serve it as `application/wasm`, and make a missing path return 404, not your app's index page.

The same applies to `workerUrl` (`dist/shell-worker.js`) and, for the filesystem, `workers.fs` in `createRuntime`. Those are two different options.

## `Shell adapters on one Runtime must use the same worker and guest URLs`

Every `createShell` call on one runtime has to pass the same `wasmUrl` and `workerUrl` (or none). The first call registers the program. Use one pair per runtime.

## `UtilityConflictError`

Either the utility is already installed on this runtime, or another file or directory already exists at `/bin/<name>`. Dispose the first installation, or remove the other entry. A file holding this utility's own unchanged marker does not conflict. See [Install utilities](guides/install-utilities.md#handle-conflicts).

## A script that prints a lot stops making progress

The shell writes to a 256 KiB output ring, and the page has to drain it. When the ring is full, the shell waits. If your page stopped calling `shell.terminal.drain()`, the script blocks until you call it again. Drain on a timer, as in [Embed a shell in a page](guides/embed-in-a-page.md#run-a-script).

## The page shows `WORKSPACE_BUSY`

Another tab owns the same saved workspace. Waffle gives one tab a workspace at a time, so the second tab fails instead of sharing it. Close the other tab and press Restart. See [Storage ownership](browser-runtime.md#storage-ownership-and-disposal).

## The page shows `UNSUPPORTED_FORMAT`

The page opened a workspace saved by the filesystem Waffle used before diskfs. Waffle neither reads nor migrates it. The demo's default workspace is `bash-web`, a new name, so this happens only when a page names an old workspace, such as `waffle-workspace`, explicitly. Open a different workspace. To delete the old one, clear the site's data in the browser; its files are lost.

## `Runtime is disposed`

Something called `createShell` or an `install*` function after `runtime.dispose()`. Dispose the runtime last, after every shell and installation has stopped.

## The WASI build cannot find wasi-sdk

`scripts/wasi-build.ts` reads `WASI_SDK_PATH`. Its built-in default fits only one Linux layout, so set the variable to your wasi-sdk 34.0 directory before `npm run build:shell` or `npm run build:browser`. See [Development](development.md#prerequisites).

## Still stuck

Open an issue at [github.com/waffle-computer/bash-web/issues](https://github.com/waffle-computer/bash-web/issues) with the exact error, the browser, and the output of `shell.diagnostics()`.
