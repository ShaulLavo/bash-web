import { installFilesystemWorker } from "@waffle-os/runtime/adapter/worker";

interface FilesystemScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown, transfer?: Transferable[]): void;
}

// Each session gets its own kernel; Node has no IndexedDB or OPFS, so only memory storage opens.
function installSession(scope: FilesystemScope): void {
  installFilesystemWorker(scope);
}

const host = globalThis as unknown as {
  __bashWebPooledWorker?: boolean;
  __bashWebInstallSession?: (scope: FilesystemScope) => void;
};

if (host.__bashWebPooledWorker) {
  host.__bashWebInstallSession = installSession;
} else {
  installSession(globalThis as unknown as FilesystemScope);
}
