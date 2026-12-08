// A dependency-free subset of .gitignore semantics: comments, negation,
// directory-only rules, anchoring, and the *, **, ?, [...] wildcards.
// Files are read like any other text file; Git itself is never invoked.

function escapeRegex(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const afterSlash = i === 0 || glob[i - 1] === '/';
        if (afterSlash && glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
          continue;
        }
        if (afterSlash && i + 2 === glob.length) {
          out += '.*';
          i += 1;
          continue;
        }
        i += 1;
      }
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) {
        out += '\\[';
      } else {
        let set = glob.slice(i + 1, end).replaceAll('\\', '\\\\');
        if (set.startsWith('!')) set = `^${set.slice(1)}`;
        out += `[${set}]`;
        i = end;
      }
    } else if (ch === '\\' && i + 1 < glob.length) {
      out += escapeRegex(glob[i + 1]);
      i += 1;
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

export function parseGitignore(content) {
  const rules = [];
  for (const raw of content.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }
    if (!line) continue;
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    const body = globToRegex(line);
    rules.push({ negate, dirOnly, regex: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`) });
  }
  return rules;
}

/**
 * @param {{ base: string, rules: ReturnType<typeof parseGitignore> }[]} stack
 *   .gitignore files from the project root down to the entry's folder.
 */
export function isGitignored(stack, rel, isDir) {
  let ignored = false;
  for (const { base, rules } of stack) {
    if (base && !rel.startsWith(`${base}/`)) continue;
    const sub = base ? rel.slice(base.length + 1) : rel;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(sub)) ignored = !rule.negate;
    }
  }
  return ignored;
}
