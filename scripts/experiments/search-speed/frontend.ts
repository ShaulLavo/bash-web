import type { Runtime } from 'waffle';
import { Jobs, readBatch, walk, type CountResult, type LineQuery } from './primitives';
export type Query = LineQuery & { ext: string; deps: boolean };
export class Prototype {
  private readonly jobs = new Jobs(4);
  private readonly abort = new AbortController();
  constructor(private readonly runtime: Runtime) {}
  async search(query: Query, zeros: boolean) {
    const walkResult = await walk(this.runtime, '**/*.' + query.ext, query.deps ? undefined : 'node_modules/**');
    const counts: CountResult[] = [];
    let readMs = 0, matchWaitMs = 0, regexWorkerSumMs = 0, bytes = 0;
    for (let offset = 0; offset < walkResult.files.length; offset += 32) {
      const started = performance.now();
      const files = await readBatch(this.runtime, walkResult.files.slice(offset, offset + 32), this.abort.signal);
      readMs += performance.now() - started;
      bytes += files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
      const matching = performance.now();
      const results = await Promise.all(Array.from({ length: 4 }, (_, part) => this.jobs.run(files.slice(part * 8, part * 8 + 8), query)));
      for (const result of results) { counts.push(...result.counts); regexWorkerSumMs += result.regexMs; }
      matchWaitMs += performance.now() - matching;
    }
    const outputStart = performance.now();
    counts.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const output = new TextEncoder().encode(counts.filter(item => zeros || item.count > 0).map(item => './' + item.path.slice('/fixture/'.length) + ':' + item.count + '\n').join(''));
    return { output, status: counts.some(item => item.count > 0) ? 0 : 1, members: walkResult.files.map(path => path.slice('/fixture/'.length)), bytes, stages: { walkMs: walkResult.walkMs, filterMs: walkResult.filterMs, readMs, matchWaitMs, regexWorkerSumMs, outputMs: performance.now() - outputStart } };
  }
  close() { this.abort.abort(); this.jobs.close(); }
}
