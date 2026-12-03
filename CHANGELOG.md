# bash-web

## 0.0.116

### Patch Changes

- c644291: A session that exits now reports the shell's exit status: `onState("exited", "exit status N")` and the new `exitStatus` getter.

## 0.0.115

### Patch Changes

- 142500c: Pin `@waffle-os/runtime@0.0.163` (host interface 4) and enforce `readFile({ maxBytes })` across prompt filesystem reads.

## 0.0.114

### Patch Changes

- 2560faf: Use Waffle atomic conditional marker removal (`remove(path, { ifContent })`) and `Promise.allSettled` rollback/disposal in shell command installation.
