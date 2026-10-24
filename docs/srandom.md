# SRANDOM

Each read of the live SRANDOM special variable requests four bytes of operating-system entropy and formats the resulting unsigned 32-bit integer. WASI uses the pinned runtime's `wasi_snapshot_preview1.random_get`, which Waffle implements with `crypto.getRandomValues`. Native Unix tests use `getentropy`. Entropy errors propagate as status 2. Samples may collide; there is no retry, seed, substitute or distinctness filter.

Assignments do not change what a live special-variable read returns. Unsetting it removes the hook in that shell state. Locals and command prefixes shadow it, and isolated snapshots preserve their own hook state. Explicit export captures a random environment value. Ordinary reads preserve that cache; numeric assignments can replace it while special-variable reads remain random.

The fixed four-byte entropy buffer is stack-owned. Dynamic decimal strings use the existing 32-byte admission bound, and export admits its binding before sampling. The hook adds one boolean to State and one restoration flag to the existing prefix guard. Snapshot admission continues to use the actual State size.

Recorded Bash 5.3.15 controls are in `scripts/fixtures/shell-srandom.json`; native and real-Waffle tests replay them. Implicit integer declaration attributes and evaluation of SRANDOM scalar assignment expressions remain in the deferred integer-attribute family. This implementation does not claim full SRANDOM assignment compatibility. The engine's pre-existing rejection of assignments before `eval` is unchanged.
