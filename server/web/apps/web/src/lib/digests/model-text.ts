/**
 * Sanitizers for text that reaches a digest body without being authored by
 * Canopy code.
 *
 * Three distinct untrusted sources land in the same rendered markdown:
 *
 * - **Model-authored** strings (headline, executive summary, section bodies,
 *   and the `completedTopics[].title` / `.blurb` groupings).
 * - **Contributor-authored** strings (merged PR titles and Work Entry labels),
 *   which reach the model's prompt and are also interpolated into the body by
 *   the deterministic renderers.
 * - **Client-reported telemetry** (`repoName`, `prNumber`, `prUrl`), which is
 *   accepted by `telemetry-service.ts` with only a type check and a length
 *   clamp — no character restriction — and so cannot be treated as trusted
 *   merely because it is "stored".
 *
 * Anchors in a digest body must be traceable to stored facts. That property is
 * enforced structurally here rather than by pattern-matching the output:
 *
 * 1. Link destinations are **validated, not escaped** — see `renderFactAnchor`,
 *    the single place any anchor may be emitted.
 * 2. Each untrusted prose value passed through this module has link syntax
 *    stripped to a fixpoint, so nesting within that value cannot reassemble a
 *    link out of the leftovers of an earlier pass. Callers must still sanitize
 *    every independently sourced value before composing the final markdown.
 * 3. Images are additionally neutralized at the render layer (`digest-report`
 *    overrides `img` on BOTH link policies), so a strip miss cannot become an
 *    external fetch. That override, not this module, is the real boundary for
 *    embeds.
 *
 * This lives in its own module rather than in `digest-narrative.ts` because
 * `completed-work.ts` and `high-impact.ts` both need it and are themselves
 * imported by `digest-narrative.ts`.
 */

import { GITHUB_PR_URL_PATTERN } from '@canopy/protocol/settings/digest-report';

/**
 * The only link destination shape a digest may render as an anchor. It lives
 * in `@canopy/protocol/settings/digest-report` so the shared report renderer
 * applies the same pattern at render time; re-exported for existing callers.
 */
export { GITHUB_PR_URL_PATTERN };

/** `owner/repo#123` — the only reference label shape allowed in link text. */
const FACT_REF_PATTERN = /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#(\d+)$/;

// Split keeps the capture group, so the parts alternate
// [text, fence, text, fence, ..., text] and ODD indices are the fenced blocks.
// Index parity is load-bearing: an earlier version tested
// `segment.startsWith('```')`, which classified an UNTERMINATED fence (where
// split returns the whole input as one segment) as a code block and returned
// it verbatim — bypassing the entire sanitizer for any string beginning with
// a triple backtick, including a merged PR title.
const FENCED_CODE_BLOCK = /(```[\s\S]*?```)/;

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\([^)]*\)/g;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const MARKDOWN_REFERENCE_LINK = /!?\[([^\]]*)\]\[[^\]]*\]/g;
const MARKDOWN_REFERENCE_DEFINITION = /^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm;
const MARKDOWN_AUTOLINK = /<(https?:\/\/[^>\s]+)>/gi;
// Alternates on code spans so a URL already inside one is not double-backticked.
const BARE_URL = /`[^`]*`|((?:https?:)?\/\/[^\s<>()[\]`]+)/gi;
const MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH = 64 * 1024;
const MAX_STRIP_PASSES = 64;
const MARKDOWN_NAVIGATION_PUNCTUATION = /[!()[\]<>]/g;

function clampUntrustedProseSegment(segment: string): string {
  if (segment.length <= MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH) return segment;
  // Reserve one code unit for the visible truncation marker. If the slice ends
  // on a high surrogate, drop it rather than persisting malformed UTF-16.
  let truncated = segment.slice(0, MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH - 1);
  const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}…`;
}

function stripOnce(segment: string): string {
  return segment
    .replace(MARKDOWN_IMAGE, '$1')
    .replace(MARKDOWN_LINK, '$1')
    .replace(MARKDOWN_REFERENCE_LINK, '$1')
    .replace(MARKDOWN_REFERENCE_DEFINITION, '')
    .replace(MARKDOWN_AUTOLINK, '$1');
}

/**
 * Remove navigable link and embed syntax from untrusted markdown.
 *
 * The strip runs to a **fixpoint**. A single left-to-right pass is not closed
 * under nesting: `![![![x](//a)](//b)](//evil)` collapsed to
 * `!![x](//evil)` and `[[a](u1)](u2)` to ``[a](`u2`)`` — link syntax
 * reassembled from the leftovers of the pass that was supposed to remove it.
 * Iterating until stable makes "no link or image syntax survives" a property
 * of the function rather than a coincidence of pass ordering.
 *
 * In ordinary balanced markdown, link text survives as text and URLs are
 * wrapped in code spans. Stray backticks can prevent that wrapping from being
 * syntactically balanced, so the render layer's all-anchor override remains
 * the navigation boundary. Pathological prose is length-clamped before
 * iteration; if it still exceeds the bounded nesting budget, markdown
 * navigation punctuation is removed as a fail-closed fallback. Fenced code
 * blocks are left untouched — they render as literal text, never as anchors.
 */
function stripSegment(segment: string): string {
  let current = clampUntrustedProseSegment(segment);
  // A model can emit nesting proportional to its whole response. Bounding both
  // the segment and the pass count keeps adversarial prose from turning this
  // repeated regex scan into quadratic worker time.
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const next = stripOnce(current);
    if (next === current) {
      return current.replace(BARE_URL, (match, bare: string | undefined) =>
        bare === undefined ? match : `\`${bare}\``,
      );
    }
    current = next;
  }
  // Excessive nesting is not normal prose. Preserve its characters where safe,
  // but remove every delimiter that could still assemble an anchor or embed.
  current = current.replace(MARKDOWN_NAVIGATION_PUNCTUATION, '');
  // Backtick surviving bare URLs last, so the loop above never has to reason
  // about destinations it has already neutralized.
  return current.replace(BARE_URL, (match, bare: string | undefined) =>
    bare === undefined ? match : `\`${bare}\``,
  );
}

export function stripModelAuthoredLinks(markdown: string): string {
  return markdown
    .split(FENCED_CODE_BLOCK)
    .map((segment, index) =>
      // Odd indices are matched ``` ... ``` pairs; leave them verbatim.
      index % 2 === 1 ? segment : stripSegment(segment),
    )
    .join('');
}

/** Collapse all whitespace so untrusted text cannot span markdown lines. */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Full treatment for untrusted text interpolated into an assembled markdown
 * line: strip link/embed syntax, then collapse whitespace so it cannot break
 * out of its bullet and inject a heading or a whole fabricated section.
 */
export function sanitizeModelText(value: string): string {
  // Deliberately strips WITHOUT the fenced-block carve-out. This output is
  // forced onto a single line, where a ``` fence has no block semantics left —
  // it degrades to an inline code span, and whether the link inside it stays
  // inert becomes a property of the markdown renderer rather than of this
  // function. Multi-line prose keeps the carve-out via
  // `stripModelAuthoredLinks`; single-line fields do not need it.
  return oneLine(stripSegment(value));
}

/**
 * Render the ONE kind of anchor a digest body may contain: a reference to a
 * merged pull request, built from inventory facts.
 *
 * Both `ref` and `url` originate in client-reported telemetry, which is only
 * length-clamped on ingest. Interpolating them raw let a `)` or `]` in `prUrl`
 * close the generated link early and append attacker-chosen markdown — an
 * `![...](...)` embed that fetched even for anonymous share viewers, plus a
 * *clean* GitHub PR anchor that then satisfied the render-time pattern check.
 *
 * So the values are **validated, not escaped**: anything that is not exactly a
 * GitHub pull-request URL and a well-formed `owner/repo#123` label yields no
 * anchor at all. Escaping would preserve a malformed reference as text; a
 * reference we cannot vouch for is not worth rendering.
 *
 * The label and destination must also agree on repository and pull-request
 * number. This prevents a syntactically valid telemetry pair from displaying
 * one PR label while navigating to another PR.
 *
 * Returns the raw Markdown anchor, or the empty string when no anchor may be
 * emitted. Callers own the surrounding punctuation.
 */
export function renderFactAnchor(
  ref: string | null,
  url: string | null,
): string {
  if (ref === null || url === null) return '';
  const refMatch = FACT_REF_PATTERN.exec(ref);
  const urlMatch = GITHUB_PR_URL_PATTERN.exec(url);
  if (refMatch === null || urlMatch === null) return '';
  const [, refOwner, refRepo, refNumber] = refMatch;
  const [, urlOwner, urlRepo, urlNumber] = urlMatch;
  if (refNumber !== urlNumber || refRepo !== urlRepo) return '';
  if (refOwner !== undefined && refOwner !== urlOwner) return '';
  return `[${ref}](${url})`;
}
