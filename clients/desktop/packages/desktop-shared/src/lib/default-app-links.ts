/**
 * What a person may hand to this computer's default apps from a chat
 * (CAN-10318). Main checks every request against these again; the renderer
 * uses them only to decide what to offer.
 */

/**
 * Documents a chat link may open in their default app. Anything else could
 * be a script, an app or a bare executable, which its default app runs, so
 * it stays where it is. Left out on purpose: web pages and XML (a browser
 * would run them with access to local files), legacy Office formats that
 * carry macros (`.doc`, `.xls`, `.ppt`), archives that unpack on open, and
 * PostScript (`.eps`, `.ai`). macOS package formats (`.pages`, `.key`) are
 * folders, which never open from a chat.
 */
export const CHAT_LINK_DOCUMENT_FILENAME =
  /\.(pdf|txt|md|markdown|rtf|csv|tsv|json|ya?ml|log|docx|xlsx|pptx|odt|ods|odp|epub|mp3|m4a|wav|aiff?|flac|ogg|opus|aac|png|jpe?g|gif|webp|bmp|heic|heif|tiff?|mp4|m4v|mov|webm|gdoc|gsheet|gslides)$/i;

/**
 * The extension a file name ends with, lowercased, or null when its last
 * segment has no dot followed by non-space characters. Any such suffix
 * counts, so an unknown type (`x.7z`, `x.001`, `x.sh::$DATA`) is never
 * mistaken for a plain note name.
 */
function extensionOf(name: string): string | null {
  const base = name.split(/[\\/]/).pop() ?? '';
  const match = /\.([^.\s]+)$/.exec(base);
  return match ? match[1].toLowerCase() : null;
}

const MAX_APP_LINK_LENGTH = 2048;

/** How an app link names a file. */
type NameRule =
  /** A note name: no extension, or a listed document's. */
  | 'note'
  /** A path to a file: a listed document's extension is required. */
  | 'document';

interface AppLinkAction {
  /** What the URL path names, when it names anything. */
  readonly path: NameRule | 'none';
  /** The query keys the action takes, each at most once, and what each names. */
  readonly query: Readonly<Record<string, NameRule | 'text'>>;
}

interface AppLinkScheme {
  /** The URL protocol, with its colon. */
  readonly protocol: string;
  /** The actions (URL hosts) the app may be asked for. */
  readonly actions: Readonly<Record<string, AppLinkAction>>;
}

/**
 * The app links a chat may open, each limited to actions that open or find
 * something, with exactly the query keys those actions take. Obsidian's
 * `open`, `search` and `vault` URIs, and its absolute-path form (no host),
 * open or find a note (Obsidian may offer to create a note that doesn't
 * exist yet). `new`, plugin URIs such as `adv-uri`, callback keys such as
 * `x-success`, a repeated key, and every other action stay plain text. A
 * link naming a file must name a note or a document, so no app link hands a
 * script to the operating system through Obsidian.
 */
const APP_LINK_SCHEMES: readonly AppLinkScheme[] = [
  {
    protocol: 'obsidian:',
    actions: {
      open: {
        path: 'none',
        query: { vault: 'text', file: 'note', path: 'document' },
      },
      search: { path: 'none', query: { vault: 'text', query: 'text' } },
      vault: { path: 'note', query: {} },
      '': { path: 'document', query: {} },
    },
  },
];

/** Control and invisible format characters (zero-width spaces and joiners). */
function hasHiddenCharacter(value: string): boolean {
  return /[\p{Cc}\p{Cf}]/u.test(value);
}

/**
 * Whether a decoded text or file name may reach the app. Text has no hidden
 * characters. A name also has no `#`, `^` or `|`, which an app may read as
 * a heading, block or alias, and no trailing separator, dot or space, which
 * an app may strip, so the name checked is the name the app opens. Its
 * extension must be a listed document's; a note may also have none.
 */
function isAllowedLinkedValue(value: string, rule: NameRule | 'text'): boolean {
  if (hasHiddenCharacter(value)) return false;
  if (rule === 'text') return true;
  if (/[#^|]/.test(value) || /[\\/.\s]$/.test(value)) return false;
  const extension = extensionOf(value);
  if (extension === null) return rule === 'note';
  return CHAT_LINK_DOCUMENT_FILENAME.test(`.${extension}`);
}

/**
 * The link as written when it is a supported app link, else null. A
 * supported link names a listed scheme with `//`, one of its listed actions,
 * only that action's query keys, each once, and no user, password, port or
 * fragment.
 */
export function supportedAppLink(href: string): string | null {
  if (
    href.length === 0 ||
    href.length > MAX_APP_LINK_LENGTH ||
    href.trim() !== href ||
    hasHiddenCharacter(href)
  )
    return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const scheme = APP_LINK_SCHEMES.find(
    (entry) => entry.protocol === url.protocol,
  );
  if (
    scheme === undefined ||
    !href.slice(url.protocol.length).startsWith('//') ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.hash !== ''
  )
    return null;
  const action = Object.entries(scheme.actions).find(
    ([name]) => name === url.hostname.toLowerCase(),
  )?.[1];
  if (action === undefined) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (
    action.path === 'none'
      ? path !== ''
      : !isAllowedLinkedValue(path, action.path)
  )
    return null;
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return null;
  for (const [key, value] of url.searchParams) {
    const rule = Object.entries(action.query).find(
      ([name]) => name === key,
    )?.[1];
    if (rule === undefined || !isAllowedLinkedValue(value, rule)) return null;
  }
  return href;
}

/** Whether a chat may offer `href` as an app link. */
export function isSupportedAppLink(href: string): boolean {
  return supportedAppLink(href) !== null;
}

/** A request to open a chat link in this computer's default app. */
export interface ChatLinkDefaultAppRequest {
  /** The link as the chat wrote it: a local path, a `file:` URL or an app link. */
  readonly href: string;
  readonly projectId: string;
  readonly worktreeId: string;
  /**
   * `check` says what opening would do and launches nothing; `open`
   * launches. The renderer sends `open` only from a person's click.
   */
  readonly intent: 'check' | 'open';
}

/**
 * - `available`: a check found a document that may open (nothing launched).
 * - `opened`: handed to its default app.
 * - `missing`: no file there.
 * - `not-allowed`: not a document this may open (a script, an app, a
 *   folder, a web page) or not a link this supports.
 * - `no-handler`: no app on this computer opens the link.
 * - `failed`: the OS refused; the link can be tried again.
 */
export type ChatLinkDefaultAppResult =
  | { readonly kind: 'available' }
  | { readonly kind: 'opened' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-allowed' }
  | { readonly kind: 'no-handler' }
  | { readonly kind: 'failed' };
