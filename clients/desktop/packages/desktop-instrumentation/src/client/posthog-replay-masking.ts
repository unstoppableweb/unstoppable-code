import { findSharedTextCredentialRule } from '@canopy/protocol/shared-containers';
import { POSTHOG_REPLAY_MASK_CLASS } from '../posthog-replay-privacy';

const MAX_MASKED_ATTRIBUTE_LENGTH = 256;
const MASKED_TITLE_SELECTOR = `.${POSTHOG_REPLAY_MASK_CLASS}`;
/** Attributes that can carry what a masked element shows. */
const ALWAYS_MASKED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'value',
  'data-branch',
  'data-workspace-id',
  'data-sidebar-workspace-id',
  'data-sidebar-sticky-slot-workspace-id',
  'data-active-workspace-id',
  'data-sidebar-workspace-drag-overlay-id',
  'data-sidebar-workspace-sortable-header',
  'data-project-id',
  'data-worktree-id',
  'data-parent-worktree-id',
  'data-worktree-selection-row',
  // A sidebar block's and a group's id: a worktree's, or a group's, which
  // for a paired computer's group names that computer (CAN-8093).
  'data-sidebar-group-block',
  'data-sidebar-item-group-id',
]);
/** Test IDs that interpolate a workspace, worktree, or paired computer ID. */
const IDENTIFIER_BEARING_TEST_ID =
  /^(?:sidebar-(?:cowork-|pending-)?project-|hidden-worktrees-toggle-|archived-worktree-|sidebar-org-project-placeholder-)|computer-[^:]+:/i;
const MASKED_CONTENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'alt',
  'aria-description',
  'aria-label',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
  'data-value',
  'placeholder',
  'title',
]);
/** Prefix of a workflow phase's Subagents node id, in any attribute. */
const WORKFLOW_PHASE_NODE_ID = 'workflow-phase:';
const LOCAL_FILE_URL = /file:\/\//i;
const CSS_URL = /url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi;

// Matches maskInputFn in posthog-replay-options.ts.
const INPUT_VALUE_MASK = '********';

const secretMask = (value: string): string =>
  '*'.repeat(Math.min(value.length, MAX_MASKED_ATTRIBUTE_LENGTH));

const REDACTED = '***';
// Cheap gate: every pattern below needs one of these.
const MAY_HOLD_SECRET = /[=@]|bearer|authorization|--/i;
const CREDENTIAL_NAME =
  '(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)';
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // URL userinfo: https://user:pass@host
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/?#@]+@/gi, `$1${REDACTED}@`],
  // URL query values: ?key=value&other=value
  [/([?&][^\s=&#]+=)[^\s&#"'<>]+/g, `$1${REDACTED}`],
  // Authorization header values, quoted or not, up to the closing quote or
  // line end: Authorization: Basic abc, "Authorization": "AWS4-HMAC-SHA256 …"
  [/(\bauthorization["']?\s*:\s*["']?)[^"'\n]+/gi, `$1${REDACTED}`],
  // Bearer tokens: Bearer abc123...
  [/\b(bearer)\s+[\w~+/.-]{8,}=*/gi, `$1 ${REDACTED}`],
  // Credential-named assignments: API_KEY=abc, token="abc"
  [
    new RegExp(
      String.raw`\b([\w.-]*${CREDENTIAL_NAME}[\w.-]*\s*=\s*)("[^"]*"|'[^']*'|[^\s&"']+)`,
      'gi',
    ),
    `$1${REDACTED}`,
  ],
  // Credential-named flags: --token abc, --api-key=abc
  [
    new RegExp(
      String.raw`(?<![\w-])(--[\w-]*${CREDENTIAL_NAME}[\w-]*)(=|\s+)(?!-)("[^"]*"|'[^']*'|\S+)`,
      'gi',
    ),
    `$1$2${REDACTED}`,
  ],
];

/**
 * Redact credentials that ride inside otherwise readable text, so a recorded
 * command line or URL keeps its shape but loses the secret part.
 */
function redactReplaySecrets(value: string): string {
  if (!MAY_HOLD_SECRET.test(value)) return value;
  return SECRET_PATTERNS.reduce(
    (redacted, [pattern, replacement]) =>
      redacted.replace(pattern, replacement),
    value,
  );
}

/**
 * The shared credential check names a rule, not where it matched, so text
 * it still trips once the shape-keeping redaction has run is masked whole.
 */
function maskCredentialText(value: string): string {
  return findSharedTextCredentialRule(value) === null
    ? value
    : value.replace(/\S/g, '*');
}

/**
 * Replay records text, with credentials redacted. `maskTextSelector: '*'`
 * routes every text node through this callback with its parent element; text
 * inside a {@link POSTHOG_REPLAY_MASK_CLASS} title is replaced with `*`,
 * keeping spaces. User content that is private as a whole is kept out by
 * blocking its subtree.
 */
export function recordReplayText(
  text: string,
  element?: HTMLElement | null,
): string {
  if (element?.closest(MASKED_TITLE_SELECTOR)) return text.replace(/\S/g, '*');
  return maskCredentialText(redactReplaySecrets(text));
}

/**
 * Click-event counterpart to {@link recordReplayText} when the DOM is no
 * longer available and ancestor masking has been derived from `$elements`.
 */
export function maskClickText(text: string, inMaskedSubtree: boolean): string {
  if (inMaskedSubtree) return text.replace(/\S/g, '*');
  return recordReplayText(text);
}

/** Empty every CSS `url(...)` that points at a local file. */
function emptyLocalCssUrls(value: string): string {
  return value.replace(CSS_URL, (url) =>
    LOCAL_FILE_URL.test(url) ? 'url()' : url,
  );
}

/** Keep CSS while dropping local URLs that rrweb expands from relative font paths. */
function sanitizeCssText(value: string): string {
  const withoutLocalUrls = emptyLocalCssUrls(value);
  // A file URL outside url() (for example @import) is not safe to retain.
  return LOCAL_FILE_URL.test(withoutLocalUrls)
    ? secretMask(withoutLocalUrls)
    : withoutLocalUrls;
}

/**
 * rrweb absolutizes relative URLs against the page's `file://` base, which
 * names the install path (and, for per-user installs, the OS account). The
 * replay player cannot load local files, so dropping them loses nothing.
 */
function stripLocalFileUrls(value: string): string {
  if (!LOCAL_FILE_URL.test(value)) return value;
  return emptyLocalCssUrls(value)
    .replace(/file:\/\/\S*/gi, '')
    .trim();
}

/**
 * rrweb calls this for both snapshot and attribute mutations. Every attribute
 * is recorded except `value`, sidebar identifier/branch attributes
 * (`data-branch`, `data-workspace-id`, `data-sidebar-workspace-id`,
 * `data-project-id`, `data-worktree-id`, `data-worktree-selection-row`, and
 * related sidebar identifiers), dynamic identifier-bearing `data-testid`
 * values, any value holding a workflow phase's node id, and, on or inside a {@link POSTHOG_REPLAY_MASK_CLASS} element, the
 * attributes that can carry its content (`placeholder`, `title`, `aria-label`,
 * `data-value` and the like). Local file URLs are dropped and credentials
 * redacted from every other attribute.
 */
export function maskReplayAttribute(
  name: string,
  value: string,
  element?: Element,
): string;
export function maskReplayAttribute(
  name: string,
  value: null,
  element?: Element,
): null;
export function maskReplayAttribute(
  name: string,
  value: string | null,
  element?: Element,
): string | null {
  if (!value) return value;
  const normalizedName = name.toLowerCase();
  // Same fixed placeholder as typed input, so the length stays hidden.
  // Sidebar identifier and branch attributes can carry user/peer project or
  // branch slugs outside masked text nodes, so redact them unconditionally.
  if (ALWAYS_MASKED_ATTRIBUTES.has(normalizedName)) return INPUT_VALUE_MASK;
  if (
    normalizedName === 'data-testid' &&
    IDENTIFIER_BEARING_TEST_ID.test(value)
  )
    return INPUT_VALUE_MASK;
  if (
    MASKED_CONTENT_ATTRIBUTES.has(normalizedName) &&
    element?.closest(MASKED_TITLE_SELECTOR)
  )
    return INPUT_VALUE_MASK;
  // A workflow phase's node id ends in a hash of its title (CAN-9507).
  if (value.includes(WORKFLOW_PHASE_NODE_ID)) return INPUT_VALUE_MASK;
  if (normalizedName === '_csstext') return sanitizeCssText(value);
  return maskCredentialText(redactReplaySecrets(stripLocalFileUrls(value)));
}

/**
 * Click-event counterpart to {@link maskReplayAttribute} when serialized
 * `$elements` replaces live DOM traversal for ancestor masking.
 */
export function maskClickAttribute(
  name: string,
  value: string,
  inMaskedSubtree: boolean,
): string {
  if (!value) return value;
  if (inMaskedSubtree && MASKED_CONTENT_ATTRIBUTES.has(name.toLowerCase())) {
    return INPUT_VALUE_MASK;
  }
  return maskReplayAttribute(name, value);
}
