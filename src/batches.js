import { createHash } from 'node:crypto';

const MAX_LINE_CHARS = 2000;
// A batch may close early, after it is at least this full, at an "anchor"
// file chosen by a hash of its path. Boundaries then depend on the files
// themselves rather than on everything before them, so editing or adding one
// file only changes the batches around it and the rest stay cached.
const MIN_FILL = 0.7;
const ANCHOR_ODDS = 4;

function isAnchor(key) {
  return createHash('sha1').update(key).digest()[0] % ANCHOR_ODDS === 0;
}
const HEADER_RESERVE = 300;

function renderLine(line, index) {
  const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} …[line truncated]` : line;
  return `${index + 1}| ${text}`;
}

/** Splits files into prompt-sized batches with line numbers the agent can cite. */
export function buildBatches(files, maxChars = 150_000) {
  const budget = Math.max(maxChars - HEADER_RESERVE, 1);
  const parts = [];
  for (const file of files) {
    const rendered = file.lines.map(renderLine);
    let start = 0;
    while (start < rendered.length) {
      let end = start;
      let size = 0;
      while (end < rendered.length && (end === start || size + rendered[end].length + 1 <= budget)) {
        size += rendered[end].length + 1;
        end += 1;
      }
      const body = rendered.slice(start, end).join('\n');
      parts.push({
        path: file.path,
        key: `${file.path}#${start}`,
        text: `=== FILE ${file.path} (lines ${start + 1}-${end} of ${rendered.length}) ===\n${body}\n=== END FILE ${file.path} ===\n`,
      });
      start = end;
    }
  }

  const batches = [];
  let current = null;
  for (const part of parts) {
    if (!current || (current.size > 0 && current.size + part.text.length > maxChars)) {
      current = { files: new Set(), texts: [], size: 0 };
      batches.push(current);
    }
    current.files.add(part.path);
    current.texts.push(part.text);
    current.size += part.text.length;
    if (current.size >= maxChars * MIN_FILL && isAnchor(part.key)) current = null;
  }
  return batches.map((batch, index) => ({ index, files: [...batch.files], text: batch.texts.join('\n') }));
}
