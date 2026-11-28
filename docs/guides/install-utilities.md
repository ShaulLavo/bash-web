# Install program families

Everyday external commands come from Waffle's `@waffle-os/base` package, which pulls in `@waffle-os/coreutils`, `@waffle-os/findutils`, `@waffle-os/grep`, `@waffle-os/sed`, and `@waffle-os/ripgrep`. The shell core and its builtins stay in bash-web. A command with no installed program on `PATH` exits with status `127`.

Install `@waffle-os/base` on the same caller-owned `Runtime` used for the shell, with Waffle's generic preview1 launcher:

```ts
import { installBase } from "@waffle-os/base";
import { createShell } from "bash-web";

const programs = await installBase(runtime, { launcher });
try {
  const shell = await createShell({ runtime, script: "printf hello | cat" });
  try {
    await shell.done;
  } finally {
    await shell.dispose();
  }
} finally {
  await programs.dispose();
}
```

`launcher` is the application's `GuestLauncher` for Waffle's generic preview1 worker, `@waffle-os/runtime/browser/preview1-worker`. It is not bash-web's shell worker or a second runtime. `installBase` registers the programs without fetching, compiling, or starting them. Each guest loads on first use. Families install at `/usr/bin/<name>` and declare their `/bin/<name>` aliases. The returned `path` lists the installed directories.

`@waffle-os/base` includes `cat`, `cut`, `env`, `find`, `grep`, `head`, `ls`, `mkdir`, `rg`, `sed`, `seq`, `sort`, `tail`, `uniq`, `wc`, `xargs`, and the other everyday coreutils. Separate optional families `@waffle-os/python` and `@waffle-os/git` follow the same `@waffle-os/runtime` peer and `waffleHostInterface` contract. Check `package.json` and `sources.lock.json` under `wafflePrograms` for the pinned program-family release. Each family package owns its behavior, assets, notices, and limits.

## Dispose and conflicts

Call `dispose()` after program processes stop. That call releases registrations, removes only unchanged markers created by that installation, and allows a later reinstall. Calling `runtime.dispose()` releases the whole runtime instead.

A duplicate or foreign path fails with `ProgramConflictError`. A failed multi-package install rolls back every path it created. An installation reuses an existing matching marker without claiming ownership of that file.

## Related

- [Embed a shell in a page](embed-in-a-page.md)
- [Waffle host compatibility](../waffle-host-interface.md)
- [API reference](../reference/api.md)
