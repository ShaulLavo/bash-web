---
"bash-web": patch
---

A session that exits now reports the shell's exit status: `onState("exited", "exit status N")` and the new `exitStatus` getter.
