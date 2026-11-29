# Shell worker and guest assets

`bash-web/worker` resolves to the bundled shell module worker. `bash-web/guest` exports `shellGuest`, a descriptor with a URL, a byte count, and a SHA-256 digest. A Vite embedding can use both package exports directly.

```ts
import { startBash } from "bash-web";
import workerUrl from "bash-web/worker?url";

const job = await startBash(runtime, "printf 'hello\\n'", {
  workerUrl,
});
console.log((await job.done).output);
```

For another bundler, emit the module worker using its asset mechanism and pass the emitted URL as `workerUrl`. The guest descriptor uses `new URL("./shell-engine.wasm", import.meta.url)` so a bundler can relocate the WASM with the descriptor. When serving the guest separately, spread the descriptor and replace its `url`.

With no guest option, bash-web uses the packaged descriptor and checks its byte count and SHA-256 before compiling the guest. Pass `wasm: shellGuest` with an overridden URL when serving it separately. You can also supply a different descriptor as `wasm` or a caller-managed URL as `wasmUrl`. A runtime shares the first registration's worker and guest across later shell starts and command installations. Omitted asset options inherit that registration.

`npm run build:worker` prepares the worker. `npm run build:shell:browser` builds the named WASI guest and checks it with the pinned Waffle verifier before removing its name section. The build writes the shipped guest, descriptor, and `shell-engine.provenance.json` into `dist`. The provenance records both WASM digests and the Waffle host interface used for verification. Run both commands before packing a checkout.

The embedding still supplies a Waffle runtime and serves the page with cross-origin isolation. See [Embed a shell in a page](guides/embed-in-a-page.md).
