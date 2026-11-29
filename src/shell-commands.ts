// Original installer: exposes this package's shell guest as ordinary executables so other
// programs on the same Waffle Runtime (for example Bun's package scripts) can run `sh -c`.
import type { Runtime } from "@waffle-os/runtime";
import { registerShell } from "./runtime/shell-host";
import type { ShellOptions } from "./shell";
import { installUtility, type UtilityInstallation } from "./utilities/install";
export { UtilityConflictError } from "./utilities/install";

export interface ShellCommandOptions extends Pick<ShellOptions, "wasm" | "wasmUrl" | "workerUrl"> {
  /** Canonical absolute paths. Defaults to `/bin/sh` and `/bin/bash`. */
  executables?: readonly string[];
}

export interface ShellCommandsInstallation {
  readonly executables: readonly string[];
  /** Releases these registrations and removes unchanged markers this installation created. */
  dispose(): Promise<void>;
}

/** Register the shell guest at `/bin/sh` and `/bin/bash`, sharing createShell's module. */
export async function installShellCommands(
  runtime: Runtime,
  options: ShellCommandOptions = {},
): Promise<ShellCommandsInstallation> {
  const selected = registerShell(runtime, { ...options, runtime });
  const registration = selected instanceof Promise ? await selected : selected;
  const executables = options.executables ?? ["/bin/sh", "/bin/bash"];
  const module = () => registration.module().then((loaded) => loaded.module);
  const installed: UtilityInstallation[] = [];
  try {
    for (const path of executables) {
      // Keyed by the full path: /bin/sh and /usr/bin/sh, or a shell at /opt/cat beside the
      // cat utility, are distinct registrations.
      const program = { name: `shell:${path}`, path, defaultUrl: new URL(registration.wasmUrl) };
      installed.push(
        await installUtility(runtime, program, { workerUrl: registration.workerUrl, module }),
      );
    }
  } catch (error) {
    const results = await Promise.allSettled(
      installed.map((installation) => installation.dispose()),
    );
    const errors = [
      error,
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    ];
    if (errors.length > 1) throw new AggregateError(errors, "Shell command rollback failed");
    throw error;
  }
  let disposal: Promise<void> | undefined;
  return {
    executables: installed.map((installation) => installation.executable),
    dispose() {
      disposal ??= Promise.allSettled(installed.map((installation) => installation.dispose())).then(
        (results) => {
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1) throw new AggregateError(errors, "Shell command disposal failed");
        },
      );
      return disposal;
    },
  };
}
