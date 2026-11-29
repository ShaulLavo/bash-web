export type OutputListener = (bytes: Uint8Array) => void;
export type OutputSubscriptionOptions = {
  /** Deliver retained output first. Defaults to true. */
  replay?: boolean;
  signal?: AbortSignal;
};

export class SessionOutput {
  private readonly listeners = new Map<OutputListener, () => void>();
  private buffer?: Uint8Array<ArrayBuffer>;
  private written = 0;
  private closed = false;
  private readonly limit: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new RangeError("Output limit must be a nonnegative integer.");
    this.limit = limit;
  }

  get truncated(): boolean {
    return this.written > this.limit;
  }

  snapshot(): Uint8Array {
    const buffer = this.buffer;
    if (!buffer) return new Uint8Array();
    if (this.written <= buffer.length) return buffer.slice(0, this.written);
    const offset = this.written % buffer.length;
    const bytes = new Uint8Array(buffer.length);
    bytes.set(buffer.subarray(offset));
    bytes.set(buffer.subarray(0, offset), buffer.length - offset);
    return bytes;
  }

  subscribe(listener: OutputListener, { replay = true, signal }: OutputSubscriptionOptions = {}) {
    const detach = () => {
      this.listeners.delete(deliver);
      signal?.removeEventListener("abort", detach);
    };
    const deliver = (bytes: Uint8Array) => {
      try {
        listener(bytes);
      } catch (error) {
        detach();
        console.error("Shell output listener failed", error);
      }
    };
    if (signal?.aborted) return detach;
    if (!this.closed) {
      this.listeners.set(deliver, detach);
      signal?.addEventListener("abort", detach, { once: true });
    }
    if (replay && this.written && this.limit) deliver(this.snapshot());
    return detach;
  }

  write = (bytes: Uint8Array): void => {
    if (this.closed || !bytes.length) return;
    if (this.limit) this.retain(bytes);
    this.written += bytes.length;
    for (const deliver of Array.from(this.listeners.keys())) {
      if (this.listeners.has(deliver)) deliver(bytes.slice());
    }
  };

  private retain(bytes: Uint8Array): void {
    const required = Math.min(this.written + bytes.length, this.limit);
    let buffer = this.buffer;
    if (!buffer || buffer.length < required) {
      const capacity = Math.min(this.limit, Math.max(required, (buffer?.length ?? 2048) * 2));
      const grown = new Uint8Array(capacity);
      if (buffer) grown.set(buffer);
      buffer = this.buffer = grown;
    }
    const tail = bytes.subarray(Math.max(0, bytes.length - buffer.length));
    const offset = (this.written + bytes.length - tail.length) % buffer.length;
    const first = Math.min(tail.length, buffer.length - offset);
    buffer.set(tail.subarray(0, first), offset);
    buffer.set(tail.subarray(first), 0);
  }

  close(): void {
    this.closed = true;
    for (const detach of this.listeners.values()) detach();
  }
}
