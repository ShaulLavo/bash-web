# Browser sessions

`bash-web` exports `BrowserSession` for an interactive shell and `startBash` for a script job. Both borrow the page's Waffle runtime and drain output whether a terminal view is attached or collapsed.

## Start a script job

```ts
import { startBash } from "bash-web";
import { shellGuest } from "bash-web/guest";

const job = await startBash(runtime, "pwd; ./build.sh", {
  cwd: "/home/user/project",
  wasm: shellGuest,
  signal: startup.signal,
});

const detach = job.subscribeOutput((bytes) => terminal.write(bytes));
// Call detach() when the view unmounts. A new subscription replays recent output.
const result = await job.done;
console.log(result.exitCode);
detach();
```

`cwd` sets the guest working directory directly. `startBash` resolves after the worker starts. An aborted startup rejects after admission cleanup. Once the job starts, use `interrupt()` for Ctrl+C or `dispose()` to stop it and wait for cleanup. Repeated disposal returns the same promise. `runBash` waits for the result in one call and accepts cancellation both during startup and while the script runs.

`done` resolves after shell exit, final output delivery, and process cleanup. The result includes `exitCode`, a UTF-8 decoding of the retained output, and `truncated`. A guest failure can also supply an `error` message. A cleanup failure rejects `done` and `dispose()`. Explicit disposal stops delivery immediately. Both operations leave the borrowed runtime available for other jobs.

A script job combines stdout and stderr in terminal order. Use `input` and `resize` to forward terminal events. Script output preserves newline bytes by default. Set `newlines: true` to convert bare LF to CRLF for a terminal view.

## Attach and detach a view

`subscribeOutput` synchronously delivers retained bytes and then delivers live chunks. Use its returned function or pass an `AbortSignal` to detach a subscription. An already aborted signal skips replay. Pass `replay: false` for live output only.

Replay retains the most recent 1 MiB for jobs and 256 KiB for interactive sessions. `outputLimitBytes` changes the bound. A value of zero disables retention and keeps live delivery. Read `outputTruncated` to see whether older bytes were discarded. The retained suffix can start within a UTF-8 character or terminal escape sequence. Replay is a byte history, with no screen snapshot or scrollback reconstruction. Retained output stays available after the shell exits.

## Start an interactive shell

```ts
import { BrowserSession } from "bash-web";

const session = await BrowserSession.create({
  runtime,
  cwd: "/home/user",
  env: { PS1: "$ " },
  lineEditor: { mode: "zsh" },
  cols: 80,
  rows: 24,
  onOutput: (bytes) => terminal.write(bytes),
  onState: (state, detail) => showState(state, detail),
});

session.input("echo hello\r");
await session.submit("false");
console.log(session.lastExit); // 1
await session.dispose();
```

### Options and lifetime

`SessionOptions` includes asset selection, working directory, environment, line-editor mode, and `prompt`. Omit `cols` and `rows` for an initial grid of 80 by 24. You can omit both callbacks and attach a view after the session starts.

`create` resolves after the first atomic prompt receipt, not merely worker admission. `onState` receives `starting`, `ready`, `running`, `exited`, or `failed`. A failure includes a second message argument, and `exited` includes `exit status N`, which `exitStatus` also holds: the shell's exit code, or 128 plus the signal that ended it. `state` holds the latest reported state. `running` also includes queued programmatic submissions.

`signal` cancels startup and the running session. `dispose()` aborts pending submissions, closes the bridge, stops the pump, and awaits shell disposal. Repeated calls return the same promise. `done` returns the shell's exit code and any guest error after cleanup.

Storage readiness precedes shell admission. `onStorageState` reports filesystem transitions separately from shell states. `storageStartup` can supply the page's existing lock-acquisition observation. `startupTimeoutMs` bounds shell admission and the first prompt after storage is ready; it defaults to 60 seconds.

## Input and output

`input` accepts a string or `Uint8Array`. It copies accepted bytes, queues at most 256 KiB outside the bridge, and sends chunks of at most 64 KiB as space becomes available. An oversized call throws `RangeError` without accepting any of that call. The bridge's own input capacity is separate from the page queue.

`interrupt()` and a single Ctrl+C byte discard typed-ahead input before signalling the foreground command. New input waits for the bounded discard to finish. `resize(cols, rows)` forwards terminal geometry through the bridge.

`onOutput` receives final display bytes. Bare LF becomes CRLF, existing CRLF remains unchanged even across drains, and non-text bytes remain intact. Do not apply `TerminalNewlines` again. This conversion never touches pipes or files.

## Programmatic submission and prompt receipts

`submit(command)` serializes programmatic submissions. It refuses to write into a running foreground command. Before the command, it sends Ctrl+E, Ctrl+U, and Ctrl+K, replacing the entire edited draft in both Bash and zsh editing modes. The three-key sequence clears both sides of the cursor, including a multiline zsh draft. Accepted command text uses the editor's bracketed-paste protocol, followed by one Enter. Embedded newlines remain in one draft. The editor normalizes CRLF and CR to LF and preserves tabs and other control bytes as literal text.

`submit` rejects commands larger than 64 KiB of encoded UTF-8, counted before newline normalization. It also rejects the exact reserved paste terminator `ESC [ 201 ~`. Both refusals use `RangeError` before writing clearing keys or command bytes, so the existing draft stays intact. Partial terminator prefixes and false delimiters remain literal. These limits do not change raw `input` or its separate 256 KiB page queue. Submission framing counts toward that queue, not the 64 KiB draft. A refused submission does not block later submissions.

The promise resolves with no return value after the resulting prompt receipt and queued output handoff. A terminal view may still parse those writes asynchronously. `lastPrompt` exposes the latest atomic generation and status, and `lastExit` exposes its status, initially zero. Ready callbacks see the receipt that made the session ready. Neither property parses output text to find prompts.

## Prompt-provider integration

`SessionOptions.prompt` is the same `PromptProvider` accepted by `createShell`. The session passes it unchanged. `PromptProvider`, `PromptContext`, `PromptLive`, and `PromptStart` come from `bash-web` or `bash-web/shell`; this entry defines no second provider contract. The provider remains borrowed and session disposal does not dispose it. See [Prompt hook](prompt-hook.md) for rendering and live updates.

## Limits and checks

Both entry points require cross-origin isolation, `SharedArrayBuffer`, and `Atomics.waitAsync`. `markRendered`, `metrics`, and `runtimeSnapshot` expose optional diagnostics for interactive views. `crash()` exercises the interactive failure path.

`npm run test:session` checks lifecycle, replay, input, prompt receipts, and disposal with real shared bridges. `tests/session-job.spec.ts` starts a job with a collapsed pane and exercises remount, Ctrl+C, admission cancellation, and cleanup with the shipped worker and WASM guest. `tests/session-submit.spec.ts` checks interactive submission in both editing modes. `tests/session-drain.spec.ts` checks worker wakeups and bounded drains.
