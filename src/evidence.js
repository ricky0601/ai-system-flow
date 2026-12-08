const SNIPPET_RADIUS = 3;
const SNIPPET_LINE_CHARS = 300;
const LINE_TOLERANCE = 3;

export function normalizeFilePath(value) {
  return String(value ?? '').trim().replaceAll('\\', '/').replace(/^(\.\/)+/, '');
}

/**
 * Confirms that a cited quote exists at (or within a few lines of) the cited line
 * of a file that was actually sent to the agent. Returns null when it does not.
 */
export function verifyEvidence(raw, fileIndex, allowedFiles) {
  const file = normalizeFilePath(raw?.file);
  if (!allowedFiles.has(file)) return null;
  const source = fileIndex.get(file);
  if (!source) return null;
  const quote = String(raw?.quote ?? '').replace(/^\s*\d+\|\s?/, '').trim();
  if (!quote || !Number.isInteger(raw?.line)) return null;

  const total = source.lines.length;
  const candidates = [raw.line];
  for (let offset = 1; offset <= LINE_TOLERANCE; offset += 1) candidates.push(raw.line - offset, raw.line + offset);
  const line = candidates.find((n) => n >= 1 && n <= total && source.lines[n - 1].includes(quote));
  if (!line) return null;

  const start = Math.max(1, line - SNIPPET_RADIUS);
  const end = Math.min(total, line + SNIPPET_RADIUS);
  return {
    file,
    line,
    quote,
    snippet: {
      start,
      lines: source.lines.slice(start - 1, end).map((text) => (text.length > SNIPPET_LINE_CHARS ? `${text.slice(0, SNIPPET_LINE_CHARS)}…` : text)),
    },
  };
}
