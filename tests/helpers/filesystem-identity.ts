import {
  allocateVfsIdentity,
  createIdentityAllocator,
  revokeFilesystem,
  type FilesystemConnection,
  type FilesystemIdentity,
} from "@waffle-os/runtime/adapter/host";

/** A standalone filesystem identity with its own allocator, for tests that never reach a kernel. */
export function createTestFilesystemIdentity(): FilesystemIdentity {
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
  });
}

/** Both ends of a doorbell channel for `identity`; tests close `client.port` and `server.port`. */
export function connectTestFilesystemIdentity(identity: FilesystemIdentity): {
  readonly client: FilesystemConnection;
  readonly server: FilesystemConnection;
} {
  const channel = new MessageChannel();
  return {
    client: { ...identity, port: channel.port1 },
    server: { ...identity, port: channel.port2 },
  };
}

/** Revoke `identity`. Test guests never enter a filesystem section, so nothing is left to join. */
export async function quiesceTestFilesystem(identity: FilesystemIdentity): Promise<void> {
  revokeFilesystem(identity);
}
