# Editor and terminal release integration

`tests/product-shell.spec.ts` mounts the pinned published Singapore editor and Ghostty terminal packages alongside the current workspace bash-web adapter, shell guest, and workers on one borrowed `@waffle-os/runtime` instance. CI runs this test in the required Playwright browser suite across `chromium`, `firefox`, and `webkit`.

## Fixture wiring and assets

`tests/helpers/product-shell-page.ts` is the entry script for `/product-shell/product-shell.html`. The page creates one in-memory Waffle runtime with `createRuntime` from `@waffle-os/runtime`. It opens Ghostty from `ghostty-public` with Ghostty's own Wasm runtime, then starts a shell session through `BrowserSession` from `src/session.ts` and `createShell` from `src/index.ts`.

The Wasm guest and both worker scripts come from the current workspace browser build and the installed `@waffle-os/runtime` package:

- `scripts/build/build-worker.ts` bundles `src/runtime/worker.ts` into `/shell-worker.js` and `@waffle-os/runtime/browser/fs-worker` into `/fs-worker.js`.
- `scripts/build/finish-build.ts` copies both workers into `dist/` after Vite builds the demo, so `/shell-worker.js` and `/fs-worker.js` stay at stable URLs.
- `scripts/build/build-product-shell-test.ts` builds `tests/product-shell.html` into `dist/product-shell/` and copies `public/programs/shell-engine.wasm` to `/product-shell/shell-engine.wasm`.
- Both `npm run build:browser` and `npm run build:browser:assets:ci` run `build:test:product-shell` after the ordinary browser asset build. In CI, `build:browser:assets:ci` reuses the native job's shell guest.

## Test assertions

The test checks four behaviors on the mounted page and requires zero `pageerror` events.

- **Editor input and save.** The test clicks `#editor`, inserts `printf 'joined:%s\n' draftx`, replaces the last six characters with `editedx`, deletes the trailing `x`, and clicks **Save script**. Both the saved string and a readback of `/workspace/smoke.sh` from Waffle must match the editor text. Shell `inputBytes` must stay `0`.
- **Terminal execution.** The test clicks `#terminal`, types `source /workspace/smoke.sh`, and presses `Enter`. Ghostty forwards the keystrokes through `onData` event bytes. Visible lines must contain `joined:edited` and end with `integration$`, `prompt.status` must equal `0`, and editor text must not change.
- **Focus isolation.** The test clicks back into `#editor`, presses `End`, and inserts `#`. Editor text must update while terminal `inputBytes` and visible lines stay unchanged.
- **Borrowed-runtime lifetime.** The test clicks **Dispose views** to dispose subscriptions, `BrowserSession`, `Terminal`, and `Editor`. Zero `textarea` elements may remain under `#editor` and `#terminal`, while `runtime.disposed` stays `false`. A write and read of `/workspace/after-dispose` must return `owner-alive`, and a second `createShell` run of `test -r /workspace/smoke.sh` must exit `0`. The test clicks **Dispose runtime** last and checks that `runtime.disposed` becomes `true`.

## Package pins

The editor and terminal test packages use public GitHub release archive URLs in `package.json`, with package integrity recorded in `package-lock.json` and `bun.lock`. The `ghostty-public` install name keeps this fixture separate from the demo's protected Ghostty source pin in `sources.lock.json`.

The bash-web adapter, shell worker, and shell guest come directly from the current workspace rather than a published `bash-web` archive. Because the fixture tests the workspace adapter against the workspace's installed `@waffle-os/runtime`, `tests/product-shell.spec.ts` runs without a published-adapter host-interface skip check.

| Component or install name | Version or workspace source | Authoritative pin or location |
| --- | --- | --- |
| `@singapore-editor/core`, `@singapore-editor/textbuffer` | `0.2.11`, `0.2.9` | GitHub release `singapore-47d5f77a721ef68572f8f729dac7342230f178cb` in `package.json` |
| `ghostty-public` | `ghostty-webgpu` `0.3.34` | GitHub release `v0.3.34-feeb78fa9` in `package.json` |
| Workspace bash-web adapter, worker, and guest | `src/index.ts`, `src/session.ts`, `/shell-worker.js`, `public/programs/shell-engine.wasm` | Current workspace build |
| `@waffle-os/runtime` | Selected Waffle runtime and `/fs-worker.js` | `package.json`, `sources.lock.json.waffle`, `package-lock.json`, and `bun.lock` |

To qualify a newer public Singapore or Ghostty release, update the release archive URLs in `package.json` and regenerate `package-lock.json` and `bun.lock`. Do not edit `sources.lock.json` for those editor or terminal test pins.

## Run and scope

After the normal browser build, run `npm run test:browser:integration`. That script rebuilds `dist/product-shell/` and runs `tests/product-shell.spec.ts` across every configured Playwright project.

The fixture uses Singapore's `inputRoute: "textarea"` option and Ghostty's `rendererMode: "canvas2d-fill-text"` option. WebKit covers desktop WebKit only. This test does not cover native iPhone input, IME input, clipboard actions, WebGPU, or the full Singapore and Ghostty test suites.
