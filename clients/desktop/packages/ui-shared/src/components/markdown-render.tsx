import {
  createElement,
  Children,
  Fragment,
  type ComponentPropsWithoutRef,
  type ElementType,
  type JSX,
  type ReactNode,
} from 'react';
import { RuleType, type MarkdownToJSX } from 'markdown-to-jsx';
import { Checkbox } from '../primitives/Choice';
import { DeferredMarkdownMath } from './DeferredMarkdownMath';
import { MarkdownCodeBlock } from './MarkdownCodeBlock';
import { TextLink, TEXT_LINK_INLINE_CLASS } from '../primitives/TextLink';
import { MarkdownImage } from './MarkdownImage';
import { MarkdownMermaid } from './MarkdownMermaid';
import { MAX_MERMAID_BLOCKS } from './markdown-mermaid-policy';
import { parseFileLinkLineSuffix } from '../lib/file-link-line-suffix';
import { MARKDOWN_PARSE_FLAGS } from '../lib/markdown-parse-flags';
import './markdown-overflow.css';
import {
  MAX_MATH_EXPRESSIONS_PER_DOCUMENT,
  MAX_MATH_EXPRESSION_LENGTH,
  prepareMarkdownMath,
  restoreMarkdownMathSource,
  type MarkdownMathExpression,
} from './markdown-math';
import { isSingleDollarMathEnabled } from './markdown-math-settings';

const SAFE_URL_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;
type AnchorProps = ComponentPropsWithoutRef<'a'>;

function sanitizeMarkdownUrl(value: string): string | null {
  const colon = value.indexOf(':');
  const questionMark = value.indexOf('?');
  const numberSign = value.indexOf('#');
  const slash = value.indexOf('/');

  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    SAFE_URL_PROTOCOL.test(value.slice(0, colon))
  ) {
    return value;
  }

  return null;
}

const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[\\/]/;
const FILE_URL = /^\s*file:/i;

interface LocalLinkAllowance {
  readonly windowsPaths: boolean;
  readonly fileUrls: boolean;
  readonly kept?: (href: string) => boolean;
}

const NO_LOCAL_LINKS: LocalLinkAllowance = {
  windowsPaths: false,
  fileUrls: false,
};

const SCHEME_NAME = /^[a-z][a-z0-9+-]*$/i;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSlashlessLocalLineLink(value: string): boolean {
  if (hasControlCharacter(value)) return false;
  const parsed = parseFileLinkLineSuffix(value);
  return (
    parsed.location !== null &&
    parsed.href.length > 0 &&
    parsed.href.trim() === parsed.href &&
    !parsed.href.includes(':') &&
    !SCHEME_NAME.test(parsed.href)
  );
}

function isAllowedLocalLink(
  value: string,
  allowance: LocalLinkAllowance,
): boolean {
  return (
    (allowance.windowsPaths &&
      (WINDOWS_DRIVE_PATH.test(value) || isSlashlessLocalLineLink(value))) ||
    (allowance.fileUrls && FILE_URL.test(value)) ||
    allowance.kept?.(value) === true
  );
}

function sanitizedAnchorOverride(
  override?: MarkdownToJSX.Override,
  allowance: LocalLinkAllowance = NO_LOCAL_LINKS,
): MarkdownToJSX.Override {
  let component: ElementType = 'a';
  let configuredProps: object = {};

  if (override) {
    if (typeof override === 'object') {
      component = override.component ?? component;
      configuredProps = override.props ?? configuredProps;
    } else {
      component = override;
    }
  }

  return function SanitizedMarkdownAnchor({
    href,
    ...props
  }: AnchorProps): JSX.Element {
    const mergedProps = { ...props, ...configuredProps };
    const linkHref = 'href' in configuredProps ? configuredProps.href : href;
    const safeHref =
      typeof linkHref === 'string'
        ? isAllowedLocalLink(linkHref, allowance)
          ? linkHref
          : (sanitizeMarkdownUrl(linkHref) ?? undefined)
        : undefined;

    return createElement(component, {
      ...mergedProps,
      href: safeHref,
    });
  };
}

type SanitizedAnchors = Map<string, MarkdownToJSX.Override>;

const sanitizedAnchorsByOverride = new WeakMap<object, SanitizedAnchors>();
const sanitizedAnchorsByTag = new Map<string, SanitizedAnchors>();

function stableSanitizedAnchorOverride(
  override: MarkdownToJSX.Override | undefined,
  allowance: LocalLinkAllowance,
): MarkdownToJSX.Override {
  const owner = override ?? 'a';
  let anchors =
    typeof owner === 'string'
      ? sanitizedAnchorsByTag.get(owner)
      : sanitizedAnchorsByOverride.get(owner);
  if (!anchors) {
    anchors = new Map();
    if (typeof owner === 'string') sanitizedAnchorsByTag.set(owner, anchors);
    else sanitizedAnchorsByOverride.set(owner, anchors);
  }
  const key = `${allowance.windowsPaths ? 'w' : ''}${allowance.fileUrls ? 'f' : ''}${allowance.kept ? 'k' : ''}`;
  let anchor = anchors.get(key);
  if (!anchor) {
    anchor = sanitizedAnchorOverride(override, allowance);
    anchors.set(key, anchor);
  }
  return anchor;
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*$/i;

const HIERARCHICAL_SCHEMES = new Set(['http', 'https', 'irc', 'ircs']);

export function isNavigableTranscriptHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('#')) {
    return true;
  }

  const colon = trimmed.indexOf(':');
  if (colon <= 0) {
    return false;
  }
  const scheme = trimmed.slice(0, colon);
  if (!URL_SCHEME.test(scheme)) {
    return false;
  }
  if (sanitizeMarkdownUrl(trimmed) === null) {
    return false;
  }

  const rest = trimmed.slice(colon + 1);
  if (HIERARCHICAL_SCHEMES.has(scheme.toLowerCase())) {
    if (!rest.startsWith('//')) {
      return false;
    }
    const authority = rest.slice(2).split(/[/?#]/)[0] ?? '';
    return authority.length > 0;
  }
  return rest.trim().length > 0;
}

export const TRANSCRIPT_LINK_CLASS = TEXT_LINK_INLINE_CLASS;

export function TranscriptMarkdownAnchor({
  href,
  children,
  ...props
}: AnchorProps): JSX.Element {
  if (typeof href === 'string' && isNavigableTranscriptHref(href)) {
    return (
      <TextLink
        target={undefined}
        rel={undefined}
        {...props}
        href={href}
        variant="inline"
      >
        {children}
      </TextLink>
    );
  }

  return (
    <span
      {...props}
      data-testid="markdown-non-navigable-link"
      title={typeof href === 'string' ? href : undefined}
      className="break-all underline decoration-dotted decoration-1 underline-offset-4"
    >
      {children}
    </span>
  );
}

function plainCellText(children: ReactNode): string | null {
  const parts = Children.toArray(children);
  return parts.every(
    (part) => typeof part === 'string' || typeof part === 'number',
  )
    ? parts.join('').trim()
    : null;
}

export function markdownTableCellProps(
  children: ReactNode,
  header = false,
): { 'data-compact': true | undefined } {
  const text = plainCellText(children);
  const compact =
    text &&
    (header
      ? text.length <= 6
      : text.length <= 8 &&
        /^[+-]?(?:\d+(?:[.,]\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3})+(?:,\d+)?)%?$/.test(
          text,
        ));
  return { 'data-compact': compact ? true : undefined };
}

export function MarkdownTableBlock({
  children,
  ...props
}: ComponentPropsWithoutRef<'table'>): JSX.Element {
  return (
    <div
      className="canopy-markdown-scroll canopy-markdown-table"
      data-testid="markdown-table-scroll"
      role="group"
      aria-label="Table"
      tabIndex={0}
    >
      <table {...props}>{children}</table>
    </div>
  );
}

export {
  MarkdownImage,
  MarkdownImageSourcePolicyProvider,
  MarkdownImageUnavailable,
  isRemoteContentImageSource,
  type MarkdownImageSourcePolicy,
} from './MarkdownImage';

export { TRANSCRIPT_PROSE_CLASS } from './transcript-prose';

function MarkdownOrderedList({
  children,
  ...props
}: ComponentPropsWithoutRef<'ol'>): JSX.Element {
  const count = Array.isArray(children) ? children.length : 1;
  const last = (props.start ?? 1) + count - 1;
  const style =
    last >= 100
      ? {
          ...props.style,
          '--canopy-list-extra-digits': String(last).length - 2,
        }
      : props.style;
  return (
    <ol {...props} style={style}>
      {children}
    </ol>
  );
}

export const DEFAULT_MARKDOWN_OVERRIDES: MarkdownToJSX.Overrides = {
  a: sanitizedAnchorOverride(),
  pre: MarkdownCodeBlock,
  code: ({
    children,
    className,
  }: ComponentPropsWithoutRef<'code'>): JSX.Element => (
    <code className={className}>{children}</code>
  ),
  table: MarkdownTableBlock,
  img: MarkdownImage,
  th: ({ children, ...props }: ComponentPropsWithoutRef<'th'>): JSX.Element => (
    <th {...props} {...markdownTableCellProps(children, true)}>
      {children}
    </th>
  ),
  td: ({ children, ...props }: ComponentPropsWithoutRef<'td'>): JSX.Element => (
    <td {...props} {...markdownTableCellProps(children)}>
      {children}
    </td>
  ),
  input: ({
    checked,
    readOnly,
  }: ComponentPropsWithoutRef<'input'>): JSX.Element => (
    <span className="canopy-task-marker inline-flex pr-1.5 align-middle">
      <Checkbox checked={checked} readOnly={readOnly} disabled />
    </span>
  ),
};

export const DEFAULT_MARKDOWN_OPTIONS: MarkdownToJSX.Options = {
  wrapper: Fragment,
  ...MARKDOWN_PARSE_FLAGS,
  sanitizer: sanitizeMarkdownUrl,
  overrides: DEFAULT_MARKDOWN_OVERRIDES,
};

const AUTO_DIRECTION = { dir: 'auto' };

export const TRANSCRIPT_PROSE_OPTIONS: MarkdownToJSX.Options = {
  ...DEFAULT_MARKDOWN_OPTIONS,
  overrides: {
    ...DEFAULT_MARKDOWN_OVERRIDES,
    ul: { props: AUTO_DIRECTION },
    ol: { component: MarkdownOrderedList, props: AUTO_DIRECTION },
    blockquote: { props: AUTO_DIRECTION },
  },
};

export const TRANSCRIPT_MARKDOWN_OPTIONS: MarkdownToJSX.Options = {
  ...TRANSCRIPT_PROSE_OPTIONS,
  overrides: {
    ...TRANSCRIPT_PROSE_OPTIONS.overrides,
    a: TranscriptMarkdownAnchor,
  },
};

export type MarkdownOptions = MarkdownToJSX.Options & {
  allowLocalFileLinks?: boolean;
  allowFileUrlLinks?: boolean;
  keepLinkTarget?: (href: string) => boolean;
  richBlocks?: boolean;
};
export type MarkdownOverrides = MarkdownToJSX.Overrides;

const SOFT_LINE_BREAK = /\r?\n/;

export function withSoftLineBreaks(options: MarkdownOptions): MarkdownOptions {
  const configuredRenderRule = options.renderRule;
  return {
    ...options,
    renderRule(next, node, renderChildren, state): ReactNode {
      if (node.type === RuleType.text && SOFT_LINE_BREAK.test(node.text)) {
        return node.text
          .split(SOFT_LINE_BREAK)
          .flatMap((line, index): ReactNode[] =>
            index > 0
              ? [<br key={`${state.key}-br-${index}`} />, line]
              : [line],
          );
      }
      return configuredRenderRule
        ? configuredRenderRule(next, node, renderChildren, state)
        : next();
    },
  };
}

export interface MarkdownProps {
  readonly children: string;
  readonly options?: MarkdownOptions;
  readonly streaming?: boolean;
  readonly progressive?: {
    readonly minimumCharacters?: number;
    readonly initialBlocks?: number;
    readonly blocksPerFrame?: number;
  };
}

export function markdownOptions(
  overrides?: MarkdownOverrides,
  options?: MarkdownOptions,
): MarkdownOptions {
  const anchorOverride = overrides?.a ?? options?.overrides?.a;
  const allowance: LocalLinkAllowance = {
    windowsPaths:
      options?.allowLocalFileLinks === true && anchorOverride !== undefined,
    fileUrls:
      options?.allowFileUrlLinks === true && anchorOverride !== undefined,
    ...(options?.keepLinkTarget !== undefined && anchorOverride !== undefined
      ? { kept: options.keepLinkTarget }
      : {}),
  };
  const nonAnchorAllowance: LocalLinkAllowance = {
    windowsPaths: allowance.windowsPaths,
    fileUrls: false,
  };
  const mergedOverrides: MarkdownOverrides = {
    ...DEFAULT_MARKDOWN_OVERRIDES,
    ...options?.overrides,
    ...overrides,
  };

  return {
    ...DEFAULT_MARKDOWN_OPTIONS,
    ...options,
    ...(allowance.windowsPaths || allowance.fileUrls || allowance.kept
      ? {
          sanitizer: (value: string, tag: string, attribute: string) =>
            isAllowedLocalLink(
              value,
              tag === 'a' && attribute === 'href'
                ? allowance
                : nonAnchorAllowance,
            )
              ? value
              : sanitizeMarkdownUrl(value),
        }
      : {}),
    overrides: {
      ...mergedOverrides,
      a: stableSanitizedAnchorOverride(anchorOverride, allowance),
    },
  };
}

export interface PreparedMarkdownRender {
  readonly markdown: string;
  readonly options: MarkdownOptions;
}

function fallbackDelimitedMathSource(
  expression: MarkdownMathExpression,
): string {
  return expression.display
    ? `$$${expression.source}$$`
    : `\\(${expression.source}\\)`;
}

function fencedMathSource(text: string): string {
  const source = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  return `$$\n${source}\n$$`;
}

export function prepareMarkdownRender(
  markdown: string,
  options?: MarkdownOptions,
  streaming = false,
): PreparedMarkdownRender {
  const preparedMath = prepareMarkdownMath(markdown, {
    singleDollar: isSingleDollarMathEnabled(),
  });
  const preparedOptions = markdownOptions(undefined, options);
  const richBlocks = options?.richBlocks !== false;
  const hasMermaid = richBlocks && /mermaid/i.test(markdown);
  if (!preparedMath.hasMath && !hasMermaid) {
    return { markdown, options: preparedOptions };
  }

  const configuredRenderRule = preparedOptions.renderRule;
  const configuredSlugify = preparedOptions.slugify;
  let renderedExpressionCount = preparedMath.expressions.size;
  let renderedMermaidCount = 0;
  return {
    markdown: preparedMath.markdown,
    options: {
      ...preparedOptions,
      slugify(input, defaultSlugify): string {
        const restoredInput = restoreMarkdownMathSource(
          input,
          preparedMath.originalSources,
        );
        return configuredSlugify
          ? configuredSlugify(restoredInput, defaultSlugify)
          : defaultSlugify(restoredInput);
      },
      renderRule(next, node, renderChildren, state): ReactNode {
        if (
          richBlocks &&
          node.type === RuleType.codeBlock &&
          node.lang?.toLowerCase() === 'mermaid' &&
          renderedMermaidCount < MAX_MERMAID_BLOCKS
        ) {
          renderedMermaidCount += 1;
          return (
            <MarkdownMermaid
              key={state.key}
              source={node.text}
              streaming={streaming}
            />
          );
        }
        let expression: MarkdownMathExpression | undefined;
        let source: string | undefined;
        if (node.type === RuleType.codeInline) {
          expression = preparedMath.expressions.get(node.text);
          if (expression) {
            source =
              preparedMath.originalSources.get(node.text) ??
              fallbackDelimitedMathSource(expression);
          }
        } else if (
          richBlocks &&
          node.type === RuleType.codeBlock &&
          typeof node.lang === 'string' &&
          ['latex', 'math', 'tex'].includes(node.lang.toLowerCase()) &&
          node.text.trim().length > 0 &&
          node.text.length <= MAX_MATH_EXPRESSION_LENGTH &&
          renderedExpressionCount < MAX_MATH_EXPRESSIONS_PER_DOCUMENT
        ) {
          expression = { source: node.text, display: true };
          source = fencedMathSource(node.text);
          renderedExpressionCount += 1;
        }

        if (expression && source !== undefined && !richBlocks) {
          return <Fragment key={state.key}>{source}</Fragment>;
        }
        if (expression && source !== undefined) {
          return (
            <DeferredMarkdownMath
              expression={expression}
              source={source}
              key={state.key}
            />
          );
        }
        return configuredRenderRule
          ? configuredRenderRule(next, node, renderChildren, state)
          : next();
      },
    },
  };
}
