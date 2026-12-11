# bash-web

## 0.0.118

### Patch Changes

- 88d9fa0: Rebuild `./worker` against `@waffle-os/runtime@0.0.174`.

## 0.0.117

### Patch Changes

- 682592a: Migrate shell runtime, browser harnesses, and tests onto `@waffle-os/runtime@0.0.173` (single kernel-worker VFS cutover and Firefox peer-port close fix) and rebuild `./worker`.

## 0.0.116

### Patch Changes

- c644291: A session that exits now reports the shell's exit status: `onState("exited", "exit status N")` and the new `exitStatus` getter.

## 0.0.115

### Patch Changes

- 142500c: Pin `@waffle-os/runtime@0.0.163` (host interface 4) and enforce `readFile({ maxBytes })` across prompt filesystem reads.

## 0.0.114

### Patch Changes

- 2560faf: Use Waffle atomic conditional marker removal (`remove(path, { ifContent })`) and `Promise.allSettled` rollback/disposal in shell command installation.
