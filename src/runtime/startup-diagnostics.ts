import type { RuntimeStartupObserver, RuntimeStartupStage } from "@waffle-os/runtime";

type FilesystemStartupStage = `filesystem-${RuntimeStartupStage}`;

// Waffle reports its filesystem startup without a clock; this realm stamps each stage on receipt.
const runtimeStartupStages = [
  "filesystem-opening",
  "filesystem-lock-acquired",
  "filesystem-storage-ready",
  "filesystem-ready",
  "filesystem-failed",
] as const satisfies readonly FilesystemStartupStage[];
const runtimeStartupAwaits = [["filesystem-opening", "filesystem-ready"]] as const;

const startupOperations = [
  "previous-stop",
  "terminal-open",
  "runtime-lease",
  "storage-wait",
  "session-create",
  "test-guests-fetch",
  "test-guest-fetch",
  "test-guest-body",
  "test-spin-fetch",
  "test-spin-body",
  "test-guest-compile",
  "test-bin-mkdir",
  "test-programs-mkdir",
  "test-guest-bin-write",
  "test-guest-program-write",
  "test-spin-bin-write",
  "test-spin-program-write",
  "test-start-failure-bin-write",
  "test-lazy-start-failure-bin-write",
  "test-filesystem-drain",
  "shell-home-mkdir",
  "shell-tmp-mkdir",
  "shell-bin-mkdir",
  "shell-programs-mkdir",
  "shell-executable-lookup",
  "shell-executable-write",
  "shell-filesystem-drain",
  "shell-wasm-fetch",
  "shell-wasm-body",
  "shell-wasm-compile",
  "shell-registration",
  "shell-module",
  "shell-processes",
  "shell-root-adopt",
  "shell-supervisor",
  "shell-worker-start",
] as const;
type StartupOperation = (typeof startupOperations)[number];
export type StartupStage =
  | `${StartupOperation}-${"requested" | "resolved"}`
  | FilesystemStartupStage;
export type StartupObserver = (stage: StartupStage, timestamp: number) => void | PromiseLike<void>;

const startupAwaits: readonly (readonly [StartupStage, StartupStage])[] = startupOperations
  .map((operation): readonly [StartupStage, StartupStage] => [
    `${operation}-requested`,
    `${operation}-resolved`,
  ])
  .concat(runtimeStartupAwaits);
const allowedStages = new Set<string>(
  startupAwaits
    .flatMap(([requested, resolved]): string[] => [requested, resolved])
    .concat(runtimeStartupStages),
);

/** Observers never own startup work and cannot add an await or reject it. */
export function markStartup(observer: StartupObserver | undefined, stage: StartupStage): void {
  if (!observer) return;
  try {
    const result = observer(stage, performance.timeOrigin + performance.now());
    if (result !== undefined) void Promise.resolve(result).catch(() => {});
  } catch {}
}

/** Forwards Waffle's filesystem startup stages to a bash-web observer under `filesystem-`. */
export function runtimeStartupObserver(
  observer: StartupObserver | undefined,
): RuntimeStartupObserver | undefined {
  if (!observer) return undefined;
  return (stage) => markStartup(observer, `filesystem-${stage}`);
}

export type StartupSnapshot = {
  generation: number;
  stages: Partial<Record<StartupStage, number>>;
  pending: StartupStage[];
  last: { stage: StartupStage; timestamp: number } | undefined;
};

/** One timestamp per fixed stage, isolated from callbacks belonging to a stopped generation. */
export function createStartupDiagnostics(generation: number) {
  const stages: StartupSnapshot["stages"] = {};
  let last: StartupSnapshot["last"];
  let active = true;
  const observe: StartupObserver = (stage, timestamp) => {
    if (
      !active ||
      !allowedStages.has(stage) ||
      !Number.isFinite(timestamp) ||
      timestamp < 0 ||
      stages[stage] !== undefined
    )
      return;
    stages[stage] = timestamp;
    if (!last || timestamp >= last.timestamp) last = { stage, timestamp };
  };
  return {
    observe,
    stop() {
      active = false;
    },
    snapshot(): StartupSnapshot {
      const pending = startupAwaits
        .filter(
          ([requested, resolved]) =>
            stages[requested] !== undefined && stages[resolved] === undefined,
        )
        .map(([requested]) => requested);
      return { generation, stages: { ...stages }, pending, last: last && { ...last } };
    },
  };
}
