import type { SearchFile, LineQuery } from './primitives';
function count(file: SearchFile, regex: RegExp) {
  const lines = new TextDecoder().decode(file.bytes).split('\n');
  if (lines.at(-1) === '') lines.pop();
  let count = 0;
  for (const line of lines) if (regex.test(line)) count++;
  return { path: file.path, count };
}
function escape(text: string) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
globalThis.onmessage = (event: MessageEvent<{ id: number; files: SearchFile[]; query: LineQuery }>) => {
  const { id, files, query } = event.data;
  const started = performance.now();
  const regex = new RegExp(query.fixed ? escape(query.pattern) : query.pattern, query.icase ? 'i' : '');
  const counts = files.map(file => count(file, regex));
  globalThis.postMessage({ id, counts, regexMs: performance.now() - started });
};
