import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function blankSourceMapDirectives(source, fileName = 'file.js') {
  const ts = require('typescript');
  const parsed = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const directives = new Map();
  const collect = (ranges) => {
    for (const range of ranges ?? []) {
      const comment = source.slice(range.pos, range.end);
      const contents = comment.startsWith('//')
        ? comment.slice(2)
        : comment.slice(2, -2);
      if (/^\s*[#@]\s*sourceMappingURL\s*=/.test(contents))
        directives.set(range.pos, range.end);
    }
  };
  const nodes = [parsed];
  while (nodes.length > 0) {
    const node = nodes.pop();
    collect(ts.getLeadingCommentRanges(source, node.pos));
    collect(ts.getTrailingCommentRanges(source, node.end));
    for (const child of node.getChildren(parsed)) nodes.push(child);
  }
  if (directives.size === 0) return source;
  const pieces = [];
  let cursor = 0;
  for (const [start, end] of [...directives].sort(([a], [b]) => a - b)) {
    pieces.push(
      source.slice(cursor, start),
      source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '),
    );
    cursor = end;
  }
  pieces.push(source.slice(cursor));
  return pieces.join('');
}
