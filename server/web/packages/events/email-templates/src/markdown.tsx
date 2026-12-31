import { Heading, Link, Text } from '@react-email/components';
import { createElement, type CSSProperties, type ReactNode } from 'react';
import { EMAIL_PALETTE } from './templates/layout';

const textStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '16px',
  lineHeight: '24px',
  margin: '0 0 16px',
};
const headingStyle: CSSProperties = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '18px',
  lineHeight: '26px',
  margin: '20px 0 8px',
};
const linkStyle: CSSProperties = {
  color: EMAIL_PALETTE.cta,
  textDecoration: 'underline',
};

function safeHref(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export interface RestrictedMarkdownOptions {
  allowLinks?: boolean;
}

function inline(
  value: string,
  keyPrefix: string,
  allowLinks: boolean,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > cursor) nodes.push(value.slice(cursor, match.index));
    const key = `${keyPrefix}-${match.index}`;
    if (match[2] !== undefined) {
      const href = allowLinks ? safeHref(match[3]) : null;
      const label = inline(match[2], key, allowLinks);
      if (href) {
        nodes.push(
          createElement(Link, { href, style: linkStyle, key }, ...label),
        );
      } else {
        nodes.push(...label);
      }
    } else if (match[4] !== undefined) {
      nodes.push(
        createElement('strong', { key }, ...inline(match[4], key, allowLinks)),
      );
    } else {
      nodes.push(
        createElement('em', { key }, ...inline(match[5], key, allowLinks)),
      );
    }
    cursor = pattern.lastIndex;
  }
  if (cursor < value.length) nodes.push(value.slice(cursor));
  return nodes;
}

export function renderRestrictedMarkdown(
  markdown: string,
  options: RestrictedMarkdownOptions = {},
): ReactNode[] {
  const allowLinks = options.allowLinks === true;
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const output: ReactNode[] = [];
  let paragraph: string[] = [];
  let list: Array<{ ordered: boolean; value: string }> = [];
  const flushParagraph = (): void => {
    if (paragraph.length) {
      const value = paragraph.join(' ').trim();
      output.push(
        createElement(
          Text,
          { style: textStyle, key: `p-${output.length}` },
          ...inline(value, `p-${output.length}`, allowLinks),
        ),
      );
      paragraph = [];
    }
  };
  const flushList = (): void => {
    if (!list.length) return;
    const ordered = list[0].ordered;
    output.push(
      createElement(
        ordered ? 'ol' : 'ul',
        {
          key: `l-${output.length}`,
          style: { ...textStyle, paddingLeft: '24px' },
        },
        ...list.map((item, index) =>
          createElement(
            'li',
            { key: index },
            ...inline(item.value, `li-${index}`, allowLinks),
          ),
        ),
      ),
    );
    list = [];
  };
  for (const line of lines) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const item = /^\s*(?:(\d+)\.|[-*])\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      output.push(
        createElement(
          Heading,
          {
            as:
              heading[1].length === 1
                ? 'h1'
                : heading[1].length === 2
                  ? 'h2'
                  : 'h3',
            style: headingStyle,
            key: `h-${output.length}`,
          },
          ...inline(heading[2], `h-${output.length}`, allowLinks),
        ),
      );
    } else if (item) {
      flushParagraph();
      const ordered = item[1] !== undefined;
      if (list.length && list[0].ordered !== ordered) flushList();
      list.push({ ordered, value: item[2] });
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  flushList();
  return output;
}
