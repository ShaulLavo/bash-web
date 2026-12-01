import type { ProcessHandle } from "@waffle-os/runtime/adapter/host";
import { captureNativeReturn } from "@waffle-os/runtime/adapter/host";
import type { WorkerProcessTransport } from "@waffle-os/runtime/adapter/host";

/** Capture before admission or an embedding hook can collect the process row. */
export function captureShellWorkerStop(transport: WorkerProcessTransport) {
  const returned = captureNativeReturn(transport);
  return (worker?: Pick<ProcessHandle, "terminate">): void | Promise<void> => {
    const stopping = worker?.terminate();
    if (stopping) return stopping.then(returned);
    returned();
  };
}
