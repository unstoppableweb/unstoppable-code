/**
 * Multi-page site artifacts (CAN-8079, docs/shared-artifacts.md). A `site`
 * revision is one stored object: a versioned JSON bundle of prepared HTML
 * pages. Desktop main builds it, the hosted upload route validates it with
 * `parseSharedArtifactSiteBundle`, and the browser viewer parses it and
 * resolves every page link with `resolveSharedArtifactSiteNavigation`, so all
 * three agree on the format and the navigation rules.
 *
 * Dependency-free (no Zod, Node or network), like the rest of this module.
 * Nothing here throws.
 */

export const SHARED_ARTIFACT_SITE_MEDIA_TYPE =
  'application/vnd.canopy.site+json';
export const SHARED_ARTIFACT_SITE_BUNDLE_VERSION = 1;
export const SHARED_ARTIFACT_SITE_ENTRY_PATH = 'index.html';
export const MAX_SHARED_ARTIFACT_SITE_PAGES = 50;
/** Characters, after NFC normalization. */
export const MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_LENGTH = 512;
export const MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_SEGMENTS = 16;
/** Longest link the frame forwards and the resolver reads. */
export const MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH = 2048;

export interface SharedArtifactSitePage {
  /** Site-relative, normalized by `normalizeSharedArtifactSitePagePath`. */
  readonly path: string;
  /** The prepared page: assets inlined, no `<base>`, no http-equiv metas. */
  readonly html: string;
}

export interface SharedArtifactSiteBundle {
  readonly version: typeof SHARED_ARTIFACT_SITE_BUNDLE_VERSION;
  readonly entry: typeof SHARED_ARTIFACT_SITE_ENTRY_PATH;
  /** Sorted by path in code-unit order when built by the serializer. */
  readonly pages: readonly SharedArtifactSitePage[];
}

/** Why `parseSharedArtifactSiteBundle` refused a document. */
export const SHARED_ARTIFACT_SITE_BUNDLE_REFUSALS = [
  'malformed',
  'unknownKey',
  'unsupportedVersion',
  'invalidEntry',
  'entryMissing',
  'pageCount',
  'invalidPage',
  'invalidPagePath',
  'duplicatePagePath',
] as const;
export type SharedArtifactSiteBundleRefusal =
  (typeof SHARED_ARTIFACT_SITE_BUNDLE_REFUSALS)[number];

/**
 * Why desktop refused to publish a folder as a site. Carried locally beside
 * `core.sharedArtifact.unsupportedContent` (IPC failures, agent refusal text),
 * never sent to the server. Listed in the order preparation checks them.
 */
export const SHARED_ARTIFACT_SITE_REFUSAL_REASONS = [
  'entryMissing',
  'folderTooLarge',
  'tooManyPages',
  'invalidPagePath',
  'invalidPageEncoding',
  'moduleImport',
  'referenceOutsideFolder',
  'referenceNotFound',
  'assetLimitExceeded',
  'unsupportedReference',
] as const;
export type SharedArtifactSiteRefusalReason =
  (typeof SHARED_ARTIFACT_SITE_REFUSAL_REASONS)[number];

export function isSharedArtifactSiteRefusalReason(
  value: unknown,
): value is SharedArtifactSiteRefusalReason {
  return SHARED_ARTIFACT_SITE_REFUSAL_REASONS.some(
    (reason) => reason === value,
  );
}

const PAGE_SUFFIX = '.html';
// C0 controls, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * The normalized site-relative path of a page, or null when `value` is not a
 * page path: NFC; `/`-separated; no empty, `.` or `..` segment; no leading
 * `/`, backslash or control character; ending in lower-case `.html` after a
 * non-empty name; within the length and segment bounds.
 */
export function normalizeSharedArtifactSitePagePath(
  value: unknown,
): string | null {
  if (typeof value !== 'string') return null;
  const path = value.normalize('NFC');
  if (
    path.length === 0 ||
    path.length > MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_LENGTH ||
    path.includes('\\') ||
    CONTROL_CHARACTER.test(path)
  ) {
    return null;
  }
  const segments = path.split('/');
  if (segments.length > MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_SEGMENTS)
    return null;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  const last = segments[segments.length - 1];
  if (
    last === undefined ||
    last.length <= PAGE_SUFFIX.length ||
    !last.endsWith(PAGE_SUFFIX)
  ) {
    return null;
  }
  return path;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Own keys only, so a parsed `__proto__` key is seen and refused. */
function hasExactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.getOwnPropertyNames(record);
  return (
    own.length === keys.length &&
    own.every((key) => keys.includes(key)) &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(record, key))
  );
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

export type SharedArtifactSiteBundleParseResult =
  | { readonly ok: true; readonly bundle: SharedArtifactSiteBundle }
  | { readonly ok: false; readonly reason: SharedArtifactSiteBundleRefusal };

/**
 * Parses and validates a bundle document. Refuses unknown or missing keys,
 * another version or entry, an entry missing from `pages`, zero or more than
 * `MAX_SHARED_ARTIFACT_SITE_PAGES` pages, a non-string `html`, a path not
 * already in normalized form, and paths that collide case-insensitively.
 */
export function parseSharedArtifactSiteBundle(
  text: string,
): SharedArtifactSiteBundleParseResult {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isPlainRecord(document)) return { ok: false, reason: 'malformed' };
  if (!hasExactKeys(document, ['version', 'entry', 'pages']))
    return { ok: false, reason: 'unknownKey' };
  if (ownValue(document, 'version') !== SHARED_ARTIFACT_SITE_BUNDLE_VERSION)
    return { ok: false, reason: 'unsupportedVersion' };
  if (ownValue(document, 'entry') !== SHARED_ARTIFACT_SITE_ENTRY_PATH)
    return { ok: false, reason: 'invalidEntry' };
  const rawPages = ownValue(document, 'pages');
  if (!Array.isArray(rawPages)) return { ok: false, reason: 'malformed' };
  if (
    rawPages.length === 0 ||
    rawPages.length > MAX_SHARED_ARTIFACT_SITE_PAGES
  ) {
    return { ok: false, reason: 'pageCount' };
  }
  const pages: SharedArtifactSitePage[] = [];
  const seen = new Set<string>();
  for (const rawPage of rawPages) {
    if (!isPlainRecord(rawPage)) return { ok: false, reason: 'invalidPage' };
    if (!hasExactKeys(rawPage, ['path', 'html']))
      return { ok: false, reason: 'unknownKey' };
    const path = ownValue(rawPage, 'path');
    const html = ownValue(rawPage, 'html');
    if (typeof path !== 'string' || typeof html !== 'string')
      return { ok: false, reason: 'invalidPage' };
    if (normalizeSharedArtifactSitePagePath(path) !== path)
      return { ok: false, reason: 'invalidPagePath' };
    const folded = path.toLowerCase();
    if (seen.has(folded)) return { ok: false, reason: 'duplicatePagePath' };
    seen.add(folded);
    pages.push({ path, html });
  }
  if (!pages.some((page) => page.path === SHARED_ARTIFACT_SITE_ENTRY_PATH))
    return { ok: false, reason: 'entryMissing' };
  return {
    ok: true,
    bundle: {
      version: SHARED_ARTIFACT_SITE_BUNDLE_VERSION,
      entry: SHARED_ARTIFACT_SITE_ENTRY_PATH,
      pages,
    },
  };
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The bundle document for `pages`: fixed key order, pages sorted by path in
 * code-unit order, no whitespace. The same pages give the same text in any
 * order and locale. Callers validate the result with
 * `parseSharedArtifactSiteBundle`.
 */
export function serializeSharedArtifactSiteBundle(
  pages: readonly SharedArtifactSitePage[],
): string {
  const sorted = [...pages]
    .sort((left, right) => compareCodeUnits(left.path, right.path))
    .map((page) => ({ path: page.path, html: page.html }));
  return JSON.stringify({
    version: SHARED_ARTIFACT_SITE_BUNDLE_VERSION,
    entry: SHARED_ARTIFACT_SITE_ENTRY_PATH,
    pages: sorted,
  });
}

/**
 * The page at `path`: an exact match, then a case-insensitive one (paths are
 * unique case-insensitively, so the fallback is unambiguous).
 */
export function findSharedArtifactSitePage(
  bundle: SharedArtifactSiteBundle,
  path: string,
): SharedArtifactSitePage | null {
  const normalized = path.normalize('NFC');
  const exact = bundle.pages.find((page) => page.path === normalized);
  if (exact !== undefined) return exact;
  const folded = normalized.toLowerCase();
  return (
    bundle.pages.find((page) => page.path.toLowerCase() === folded) ?? null
  );
}

const SITE_BASE_ORIGIN = 'https://site.invalid';

function isAbsoluteUrl(href: string): boolean {
  try {
    new URL(href);
    return true;
  } catch {
    return false;
  }
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.includes('/') ? null : decoded;
  } catch {
    return null;
  }
}

function decodeFragment(hash: string): string | null {
  if (hash.length <= 1) return null;
  const raw = hash.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface SharedArtifactSiteLink {
  readonly path: string;
  readonly fragment: string | null;
}

/**
 * Resolves a link clicked on the page at `currentPath` to a page path, or null
 * when it is not a page link. Root-absolute links resolve against the site
 * root and `..` past the root clamps there (URL semantics); a directory link
 * means its `index.html`; the query is dropped and the fragment decoded.
 * Absolute URLs, protocol-relative links, malformed escapes, an encoded `/`
 * and hrefs over `MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH` are not page links.
 */
export function resolveSharedArtifactSiteLink(
  currentPath: string,
  href: string,
): SharedArtifactSiteLink | null {
  if (href.length > MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH) return null;
  if (isAbsoluteUrl(href)) return null;
  let url: URL;
  try {
    const base = new URL(
      `${SITE_BASE_ORIGIN}/${currentPath
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/')}`,
    );
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (url.origin !== SITE_BASE_ORIGIN) return null;
  const segments: string[] = [];
  for (const segment of url.pathname.slice(1).split('/')) {
    const decoded = decodeSegment(segment);
    if (decoded === null) return null;
    segments.push(decoded);
  }
  const last = segments.length - 1;
  if (segments[last] === '') segments[last] = SHARED_ARTIFACT_SITE_ENTRY_PATH;
  const path = normalizeSharedArtifactSitePagePath(segments.join('/'));
  if (path === null) return null;
  return { path, fragment: decodeFragment(url.hash) };
}

export type SharedArtifactSiteNavigation =
  | {
      readonly kind: 'page';
      readonly path: string;
      readonly fragment: string | null;
    }
  | { readonly kind: 'samePage'; readonly fragment: string | null }
  | { readonly kind: 'missing'; readonly path: string }
  | { readonly kind: 'ignored' };

/**
 * What a click on `href` from the page at `currentPath` does. A page link to
 * another page navigates; one to the page already shown only scrolls; a valid
 * page path the bundle lacks shows the page-not-found state; anything else is
 * ignored (the frame keeps today's behavior for it).
 */
export function resolveSharedArtifactSiteNavigation(
  bundle: SharedArtifactSiteBundle,
  currentPath: string,
  href: string,
): SharedArtifactSiteNavigation {
  const link = resolveSharedArtifactSiteLink(currentPath, href);
  if (link === null) return { kind: 'ignored' };
  const target = findSharedArtifactSitePage(bundle, link.path);
  if (target === null) return { kind: 'missing', path: link.path };
  const current = findSharedArtifactSitePage(bundle, currentPath);
  if (current !== null && current.path === target.path)
    return { kind: 'samePage', fragment: link.fragment };
  return { kind: 'page', path: target.path, fragment: link.fragment };
}

/**
 * The web address of a site page: the artifact's share path for the entry
 * page, otherwise the share path plus each segment percent-encoded.
 */
export function sharedArtifactSitePagePath(
  artifactId: string,
  pagePath: string,
): string {
  const base = `/share/artifacts/${encodeURIComponent(artifactId)}`;
  if (pagePath === SHARED_ARTIFACT_SITE_ENTRY_PATH) return base;
  return `${base}/${pagePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`;
}
