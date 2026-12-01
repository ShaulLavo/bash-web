import type { ReadFileOptions } from "@waffle-os/runtime";
import type { WorkBudget } from "./live";
import type { PromptFilesystem } from "./types";

export type PromptEntry = Awaited<ReturnType<PromptFilesystem["lookup"]>>;

export function isFileSizeLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { readonly name?: unknown }).name === "FileSizeLimitError";
}

export class TurnFilesystem {
  private readonly lookups = new Map<string, Promise<PromptEntry>>();
  private readonly reads = new Map<string, Promise<Uint8Array | undefined>>();
  private count = 0;

  constructor(
    readonly filesystem: PromptFilesystem,
    private readonly budget?: WorkBudget,
  ) {}

  lookup(path: string): Promise<PromptEntry> {
    const existing = this.lookups.get(path);
    if (existing) return existing;
    if (this.budget && !this.budget.active) return Promise.resolve(undefined);
    const request = this.budget
      ? this.budget.run(() => this.filesystem.lookup(path))
      : this.filesystem.lookup(path);
    this.lookups.set(path, request);
    this.count++;
    return request;
  }

  readFile(path: string, options?: ReadFileOptions): Promise<Uint8Array | undefined> {
    const maxBytes = options?.maxBytes;
    const key = `${path}\0${maxBytes ?? "unbounded"}`;
    const existing = this.reads.get(key);
    if (existing) return existing;
    if (this.budget && !this.budget.active) return Promise.resolve(undefined);
    const run = () =>
      maxBytes === undefined
        ? this.filesystem.readFile(path)
        : this.filesystem.readFile(path, { maxBytes });
    const request = this.budget ? this.budget.run(run) : run();
    this.reads.set(key, request);
    this.count++;
    return request;
  }

  checkpoint(): Promise<void> {
    return this.budget?.checkpoint() ?? Promise.resolve();
  }

  get requestCount(): number {
    return this.count;
  }
}
