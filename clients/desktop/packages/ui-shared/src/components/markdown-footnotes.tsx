import {
  Children,
  cloneElement,
  isValidElement,
  type ComponentPropsWithoutRef,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { RuleType } from 'markdown-to-jsx';
import { TextLink } from '../primitives/TextLink';
import type { MarkdownOptions } from './markdown-render';

function footnoteId(prefix: string, key: string): string {
  return prefix + key.replace(/[%\s]/g, encodeURIComponent);
}

function FootnoteList({
  children,
  prefix,
}: {
  children?: ReactNode;
  prefix: string;
}): JSX.Element {
  return (
    <footer className="canopy-markdown-footnotes">
      {Children.map(children, (note) =>
        isValidElement<ComponentPropsWithoutRef<'div'>>(note) &&
        typeof note.key === 'string' &&
        note.key.startsWith('^')
          ? cloneElement(note, {
              id: footnoteId(prefix, note.key),
              tabIndex: -1,
            })
          : note,
      )}
    </footer>
  );
}

function followFootnote(event: MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault();
  const link = event.currentTarget;
  const note = link.ownerDocument.getElementById(
    link.getAttribute('href')?.slice(1) ?? '',
  );
  note?.focus({ preventScroll: true });
  note?.scrollIntoView({ block: 'nearest' });
}

export function withMarkdownFootnotes(
  options: MarkdownOptions | undefined,
  prefix: string,
): MarkdownOptions {
  return {
    ...options,
    overrides: {
      ...options?.overrides,
      footer: { component: FootnoteList, props: { prefix } },
    },
    renderRule(next, node, renderChildren, state): ReactNode {
      if (node.type === RuleType.footnoteReference) {
        const key = '^' + node.text.toLowerCase();
        if (state.refs?.[key]) {
          return (
            <TextLink
              key={state.key}
              variant="inline"
              href={'#' + footnoteId(prefix, key)}
              onClick={followFootnote}
            >
              <sup>{node.text}</sup>
            </TextLink>
          );
        }
      }
      return options?.renderRule
        ? options.renderRule(next, node, renderChildren, state)
        : next();
    },
  };
}
