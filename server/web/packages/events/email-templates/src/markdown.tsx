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
  /**
   * Whether `[text](url)` may become a clickable link. **Defaults to false.**
   *
   * The only caller today renders an LLM-authored work summary, and the model's
   * input includes contributor-controlled free text — PR titles, plan
   * summaries, worktree summaries. That is a prompt-injection surface, and the
   * payoff for injecting it is precisely a clickable link: a concealed
   * destination inside an official product email, delivered to organization
   * owners and admins, wearing the brand's own layout. Rejecting
   * `javascript:` stops script execution; it does nothing about phishing to an
   * ordinary `https:` host.
   *
   * So link destinations authored by a model are rendered as their label text
   * and the URL is dropped. The digest's real call to action is a
   * template-owned button pointing at an application-derived URL, which is
   * unaffected.
   *
   * Opt in only for markdown Canopy itself authored.
   */
  allowLinks?: boolean;
}

/**
 * Emphasis and links nest, so each branch recurses into its own content.
 *
 * Without the recursion, `**[Ship it](https://…)**` renders as
 * `<strong>[Ship it](https://…)</strong>` — literal markdown syntax in the
 * customer's inbox. Alternation resolves leftmost-first, not by branch order,
 * so at index 0 the link alternative fails (the character is `*`) while the
 * bold alternative matches the whole construct and swallows it. Reordering the
 * alternatives cannot fix that; recursing on the captured content is what does.
 *
 * The link branch still parses even when links are disallowed — that is what
 * turns `[text](url)` into `text` rather than leaving raw markdown on screen.
 *
 * Termination: every recursive call receives the captured group, which excludes
 * its own delimiters and is therefore strictly shorter than `value`.
 */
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
      // No wrapper element when the destination is dropped — the label is
      // spliced in as if the link syntax had never been there, so
      // `**[x](url)**` stays `<strong>x</strong>` rather than gaining a stray
      // `<span>`. The label nodes already carry their own keys.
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
