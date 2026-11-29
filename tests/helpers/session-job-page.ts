import { createRuntime } from "@waffle-os/runtime";
import { runtimeSnapshot, startBash, type BashRun } from "bash-web";
import { shellGuest } from "bash-web/guest";
import workerUrl from "bash-web/worker?url";

declare global {
  interface Window {
    jobFixture: ReturnType<typeof fixture>;
  }
}

function fixture() {
  const pane = document.querySelector<HTMLDetailsElement>("#terminal");
  if (!pane) throw new Error("Missing terminal pane");
  const runtime = createRuntime({ filesystem: { mode: "memory", workerURL: "/fs-worker.js" } });
  const cwd = "/work space/quote's";
  let running: BashRun | undefined;
  let detach: (() => void) | undefined;
  let startup: AbortController | undefined;
  const closeView = () => {
    detach?.();
    detach = undefined;
    pane.querySelector("pre")?.remove();
    pane.open = false;
  };
  return {
    guest: shellGuest,
    workerUrl,
    async start(script: string) {
      const controller = new AbortController();
      startup = controller;
      await runtime.filesystem.mkdirp(cwd);
      running = await startBash(runtime, script, {
        cwd,
        workerUrl,
        wasm: shellGuest,
        signal: controller.signal,
      });
    },
    cancelStart: () => startup?.abort(new Error("cancelled before worker startup")),
    attach(alreadyAborted = false) {
      closeView();
      if (!running) throw new Error("Missing job");
      const view = document.createElement("pre");
      const decoder = new TextDecoder();
      const lease = new AbortController();
      if (alreadyAborted) lease.abort();
      const unsubscribe = running.subscribeOutput(
        (bytes) => {
          view.textContent += decoder.decode(bytes, { stream: true });
        },
        { signal: lease.signal },
      );
      detach = () => {
        lease.abort();
        unsubscribe();
      };
      pane.append(view);
      pane.open = true;
    },
    closeView,
    input: (value: string) => running?.input(value),
    interrupt: () => running?.interrupt(),
    result: () => running?.done,
    roots: () => runtimeSnapshot(runtime).roots.map(({ pid }) => pid),
    stop: () => running?.dispose(),
    async dispose() {
      startup?.abort();
      closeView();
      try {
        await running?.dispose();
      } finally {
        await runtime.dispose();
      }
    },
  };
}

window.jobFixture = fixture();
