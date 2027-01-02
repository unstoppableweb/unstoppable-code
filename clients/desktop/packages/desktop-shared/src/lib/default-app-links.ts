export const CHAT_LINK_DOCUMENT_FILENAME =
  /\.(pdf|txt|md|markdown|rtf|csv|tsv|json|ya?ml|log|docx|xlsx|pptx|odt|ods|odp|epub|mp3|m4a|wav|aiff?|flac|ogg|opus|aac|png|jpe?g|gif|webp|bmp|heic|heif|tiff?|mp4|m4v|mov|webm|gdoc|gsheet|gslides)$/i;

function extensionOf(name: string): string | null {
  const base = name.split(/[\\/]/).pop() ?? '';
  const match = /\.([^.\s]+)$/.exec(base);
  return match ? match[1].toLowerCase() : null;
}

const MAX_APP_LINK_LENGTH = 2048;

type NameRule = 'note' | 'document';

interface AppLinkAction {
  readonly path: NameRule | 'none';
  readonly query: Readonly<Record<string, NameRule | 'text'>>;
}

interface AppLinkScheme {
  readonly protocol: string;
  readonly actions: Readonly<Record<string, AppLinkAction>>;
}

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

export function hasHiddenCharacter(value: string): boolean {
  return /[\p{Cc}\p{Cf}]/u.test(value);
}

function isAllowedLinkedValue(value: string, rule: NameRule | 'text'): boolean {
  if (hasHiddenCharacter(value)) return false;
  if (rule === 'text') return true;
  if (/[#^|]/.test(value) || /[\\/.\s]$/.test(value)) return false;
  const extension = extensionOf(value);
  if (extension === null) return rule === 'note';
  return CHAT_LINK_DOCUMENT_FILENAME.test(`.${extension}`);
}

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

export function isSupportedAppLink(href: string): boolean {
  return supportedAppLink(href) !== null;
}

export type ChatLinkDefaultAppRequest = {
  readonly href: string;
  readonly projectId: string;
  readonly worktreeId: string;
} & (
  | { readonly intent: 'check'; readonly expectedKind?: never }
  | { readonly intent: 'open'; readonly expectedKind?: 'folder' }
);

export type ChatLinkDefaultAppResult =
  | { readonly kind: 'available' }
  | { readonly kind: 'folder' }
  | { readonly kind: 'opened' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-allowed' }
  | { readonly kind: 'no-handler' }
  | { readonly kind: 'failed' };
