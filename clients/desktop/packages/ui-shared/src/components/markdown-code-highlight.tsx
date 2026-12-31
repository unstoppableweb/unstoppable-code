import type { ReactNode } from 'react';
import { common, createLowlight } from 'lowlight';

const syntax = createLowlight(common);
type Token = ReturnType<typeof syntax.highlight>['children'][number];

// Code stays inert text. Only the tokenizer's spans and their classes render.
function renderToken(token: Token, key: number): ReactNode {
  if (token.type === 'text') return token.value;
  if (token.type !== 'element') return null;
  const classes = token.properties.className;
  return (
    <span
      key={key}
      className={Array.isArray(classes) ? classes.join(' ') : undefined}
    >
      {token.children.map(renderToken)}
    </span>
  );
}

export function highlightCode(language: string, source: string): ReactNode {
  if (!syntax.registered(language)) return null;
  return syntax.highlight(language, source).children.map(renderToken);
}
