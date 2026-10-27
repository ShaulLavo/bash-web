import type { Runtime } from 'waffle';

export type SearchFile = { path: string; bytes: Uint8Array<ArrayBuffer> };
export type LineQuery = { pattern: string; fixed: boolean; icase: boolean };
export type CountResult = { path: string; count: number };
type WorkerResult = { counts: CountResult[]; regexMs: number };

// A measurement adapter over public FS calls. This is not a bulk storage API.
function glob(pattern: string) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const source = escaped.replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/(?<![.])\*/g, '[^/]*');
  return new RegExp('^' + source + '$');
}

export async function walk(runtime: Runtime, include: string, exclude: string | undefined) {
  const start = performance.now();
  const all = await runtime.filesystem.listFiles('/fixture');
  const listed = performance.now();
  const accept = glob(include);
  const reject = exclude ? glob(exclude) : undefined;
  const files = all.filter(path => accept.test(path.slice('/fixture/'.length)) && !reject?.test(path.slice('/fixture/'.length)));
  return { files, walkMs: listed - start, filterMs: performance.now() - listed };
}

export async function readBatch(runtime: Runtime, paths: readonly string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const files = await Promise.all(paths.map(async path => {
    const bytes = await runtime.filesystem.readFile(path);
    if (!bytes) throw new Error(`Missing ${path}`);
    return { path, bytes: bytes.slice() };
  }));
  signal.throwIfAborted();
  return files;
}

export class Jobs {
  private readonly workers: Worker[];
  private readonly pending = new Map<number, { resolve: (value: WorkerResult) => void; reject: (error: Error) => void }>();
  private next = 0;
  constructor(size: number) {
    this.workers = Array.from({ length: size }, () => new Worker(new URL('./match-worker.js', import.meta.url), { type: 'module' }));
    this.workers.forEach(worker => {
      worker.onmessage = event => this.complete(event.data);
      worker.onerror = event => this.close(new Error(event.message));
    });
  }
  private complete(data: WorkerResult & { id: number }) {
    const pending = this.pending.get(data.id);
    if (!pending) return;
    this.pending.delete(data.id);
    pending.resolve(data);
  }
  run(files: SearchFile[], query: LineQuery): Promise<WorkerResult> {
    const id = this.next++;
    const result = new Promise<WorkerResult>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.workers[id % this.workers.length].postMessage({ id, files, query }, files.map(file => file.bytes.buffer));
    return result;
  }
  close(error = new Error('Jobs closed')) {
    this.workers.forEach(worker => worker.terminate());
    this.pending.forEach(pending => pending.reject(error));
    this.pending.clear();
  }
}
