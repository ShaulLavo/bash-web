# Editor and terminal release integration

`tests/product-shell.spec.ts` mounts the published Singapore editor, Ghostty terminal, and `bash-web-public` adapter APIs on one borrowed Waffle runtime. CI runs this test in the required Playwright browser suite across `chromium`, `firefox`, and `webkit`.

## Fixture wiring and assets

`tests/helpers/product-shell-page.ts` is the entry script for `/product-shell/product-shell.html`. The page creates one in-memory Waffle runtime with `createRuntime` from `waffle`. It opens Ghostty with Ghostty's own Wasm runtime, then starts a shell session through `BrowserSession` and `createShell` from `bash-web-public`.

The Wasm guest and both worker scripts come from the same workspace browser build and the selected, pinned Waffle runtime.

- `scripts/build/build-worker.ts` bundles `src/runtime/worker.ts` into `/shell-worker.js` and `waffle/browser/fs-worker` from the selected `waffle` package into `/fs-worker.js`.
- `scripts/build/finish-build.ts` copies both workers into `dist/` after Vite builds the demo, so `/shell-worker.js` and `/fs-worker.js` stay at stable URLs.
- `scripts/build/build-product-shell-test.ts` builds `tests/product-shell.html` into `dist/product-shell/` and copies `public/programs/shell-engine.wasm` to `/product-shell/shell-engine.wasm`.
- Both `npm run build:browser` and `npm run build:browser:assets:ci` run `build:test:product-shell` after the ordinary browser asset build. In CI, `build:browser:assets:ci` reuses the native job's shell guest.

## Test assertions

The test checks four behaviors on the mounted page and requires zero `pageerror` events.

- **Editor input and save.** The test clicks `#editor`, inserts `printf 'joined:%s\n' draftx`, replaces the last six characters with `editedx`, deletes the trailing `x`, and clicks **Save script**. Both the saved string and a readback of `/workspace/smoke.sh` from Waffle must match the editor text. Shell `inputBytes` must stay at `0`.
- **Terminal execution.** The test clicks `#terminal`, types `source /workspace/smoke.sh`, and presses `Enter`. Ghostty forwards the keystrokes through `onData` event bytes. Visible lines must contain `joined:edited` and end with `integration$`, `prompt.status` must equal `0`, and editor text must not change.
- **Focus isolation.** The test clicks back into `#editor`, presses `End`, and inserts `#`. Editor text must update while terminal `inputBytes` and visible lines stay unchanged.
- **Borrowed-runtime lifetime.** The test clicks **Dispose views** to dispose subscriptions, `BrowserSession`, `Terminal`, and `Editor`. Zero textarea elements may remain under `#editor` and `#terminal`, while `runtime.disposed` stays `false`. A write and read of `/workspace/after-dispose` must return `owner-alive`, and a second `createShell` run of `test -r /workspace/smoke.sh` must exit with `0`. The test clicks **Dispose runtime** last and checks that `runtime.disposed` becomes `true`.

## Package pins

Test-only editor, terminal, and adapter packages use public GitHub release archive URLs in `package.json`. The selected Waffle runtime uses its exact npm specifier. Both `package-lock.json` and `bun.lock` record package integrity. The `bash-web-public` and `ghostty-public` names keep this fixture separate from the demo's protected Ghostty source pin in `sources.lock.json`.

| Install name | Package | Authoritative source |
| --- | --- | --- |
| `@singapore-editor/core`, `@singapore-editor/textbuffer` | `0.2.11`, `0.2.9` | GitHub release `singapore-47d5f77a721ef68572f8f729dac7342230f178cb` |
| `ghostty-public` | `ghostty-webgpu` `0.3.34` | GitHub release `v0.3.34-feeb78fa9` |
| `bash-web-public` | `bash-web` `0.0.113`, adapter APIs | GitHub release `bash-web-v0.0.113`, source `7c458c22`, host interface `3` |
| `waffle` | `@waffle-os/runtime` `0.0.158` | `npm:@waffle-os/runtime@0.0.158`, host interface `3` |

`tests/product-shell.spec.ts` compares `waffleHostInterface` in `node_modules/bash-web-public/package.json` with `waffleHostInterface` in `node_modules/waffle/package.json`. A published `bash-web` adapter bundles Waffle code for the host interface of its release. If those integers differ, Playwright skips the test until a `bash-web` release exists on the new interface and `bash-web-public` points to it.

To qualify a newer public test tuple, update the test dependency URLs in `package.json` and regenerate `package-lock.json` and `bun.lock`. Do not edit `sources.lock.json` for this test.

## Run and scope

After the normal browser build, run `npm run test:browser:integration`. That script rebuilds `dist/product-shell/` and runs `tests/product-shell.spec.ts` across every configured Playwright project.

The fixture uses Singapore's `inputRoute: "textarea"` option and Ghostty's `rendererMode: "canvas2d-fill-text"` option. WebKit covers desktop WebKit only. This test does not cover native iPhone input, IME input, clipboard actions, WebGPU, or the full Singapore and Ghostty test suites.
