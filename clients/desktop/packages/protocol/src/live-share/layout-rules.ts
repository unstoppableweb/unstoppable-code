import type {
  LiveShareLayout,
  LiveShareLayoutNode,
  LiveShareLayoutTab,
} from '../canopy-core/core/liveShareHost/layout';
import { redactSecrets } from '../secret-redaction';

export type LiveShareBrowserUrlClass =
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'dev-server'; readonly url: string; readonly port: number }
  | { readonly kind: 'file'; readonly path: string };

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]') return true;
  const octets = ipv4(host);
  return octets !== null && octets[0] === 127;
}

function ipv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) =>
    /^\d{1,3}$/.test(part) ? Number(part) : NaN,
  );
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function isPrivateHost(host: string): boolean {
  const octets = ipv4(host);
  if (octets !== null) {
    const [a = 0, b = 0] = octets;
    return (
      a === 0 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (host.startsWith('[')) {
    return true;
  }
  if (!host.includes('.')) return true;
  return /\.(?:local|lan|internal|home\.arpa|corp|intranet)$/.test(host);
}

function cleaned(url: URL): string {
  const copy = new URL(url.href);
  copy.username = '';
  copy.password = '';
  copy.hash = '';
  return redactSecrets(copy.href);
}

function filePath(url: URL): string | null {
  if (url.host !== '') return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (path.includes('\0')) return null;
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

export function classifyLiveShareBrowserUrl(
  raw: string,
): LiveShareBrowserUrlClass | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === 'file:') {
    const path = filePath(url);
    return path === null ? null : { kind: 'file', path };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '') return null;
  if (isLoopbackHost(host)) {
    const port =
      url.port === ''
        ? url.protocol === 'https:'
          ? 443
          : 80
        : Number(url.port);
    return { kind: 'dev-server', url: cleaned(url), port };
  }
  if (isPrivateHost(host)) return null;
  return { kind: 'external', url: cleaned(url) };
}

export function pruneLiveShareLayout(
  layout: LiveShareLayout,
  keep: (tab: LiveShareLayoutTab) => boolean,
): LiveShareLayout {
  const groups = new Set<string>();
  const prune = (node: LiveShareLayoutNode): LiveShareLayoutNode[] => {
    if (node.type === 'leaf') {
      const tabs = node.tabs.filter(keep);
      if (tabs.length === 0) return [];
      groups.add(node.groupId);
      const activeTabId =
        node.activeTabId !== null &&
        tabs.some((tab) => tab.tabId === node.activeTabId)
          ? node.activeTabId
          : null;
      return [{ ...node, tabs, activeTabId }];
    }
    const children = node.children.flatMap(prune);
    const [only] = children;
    if (children.length === 0 || !only) return [];
    if (children.length > 1) return [{ ...node, children }];
    return only.type === 'leaf'
      ? [{ ...only, size: node.size }]
      : [...only.children];
  };
  let root: LiveShareLayoutNode | null = null;
  let orientation = layout.orientation;
  if (layout.root?.type === 'leaf') {
    root = prune(layout.root)[0] ?? null;
  } else if (layout.root) {
    const children = layout.root.children.flatMap(prune);
    const [only] = children;
    if (children.length > 1) root = { ...layout.root, children };
    else if (only?.type === 'leaf') root = only;
    else if (only) {
      root = only;
      orientation = orientation === 0 ? 1 : 0;
    }
  }
  const kept = (id: string | null): string | null =>
    id !== null && groups.has(id) ? id : null;
  return {
    ...layout,
    root,
    orientation,
    activeGroupId: kept(layout.activeGroupId),
    maximizedGroupId: kept(layout.maximizedGroupId),
  };
}
