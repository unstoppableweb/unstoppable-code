import { requestBrowserPanel } from '@/lib/browserPanelActivation';
import { extractIpcErrorMessage } from '@/lib/errors';
import { useBrowserStore } from '@/stores/browserStore';

export function absolutePathToFileUrl(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/');
  const rooted = /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized}`
    : normalized;
  const encoded = rooted
    .split('/')
    .map((segment, index) =>
      index === 1 && /^[A-Za-z]:$/.test(segment)
        ? segment
        : encodeURIComponent(segment),
    )
    .join('/');
  return `file://${encoded}`;
}

export function fileUrlToAbsolutePath(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== 'file:' || parsed.host !== '') return null;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

export function isBrowserRenderedFile(filename: string): boolean {
  return /\.html?$/i.test(filename);
}

export async function openFileInBrowserPanel(
  projectId: string,
  worktreeId: string,
  absolutePath: string,
  options: {
    originChatTabId?: string;
    focus?: boolean;
    awaitReady?: boolean;
    reuseBrowserId?: string;
    preserveSelection?: boolean;
    onFailure?: (reason: string) => void;
  } = {},
): Promise<string | null> {
  const url = absolutePathToFileUrl(absolutePath);
  const activationOptions =
    options.focus === undefined && !options.preserveSelection
      ? undefined
      : {
          ...(options.focus === undefined ? {} : { focus: options.focus }),
          ...(options.preserveSelection ? { preserveSelection: true } : {}),
        };
  const existing = options.reuseBrowserId
    ? useBrowserStore.getState().worktrees[`${projectId}/${worktreeId}`]
        ?.browsers[options.reuseBrowserId]
    : undefined;
  if (existing?.url === url && options.reuseBrowserId) {
    const activated = await requestBrowserPanel(
      projectId,
      worktreeId,
      options.reuseBrowserId,
      options.originChatTabId,
      activationOptions,
    ).catch(() => false);
    return activated ? options.reuseBrowserId : null;
  }
  const opened = useBrowserStore
    .getState()
    .openUrlFromDevServer(projectId, worktreeId, { url });
  if (opened === null) {
    return null;
  }
  const activated = await requestBrowserPanel(
    projectId,
    worktreeId,
    opened.browserId,
    options.originChatTabId,
    activationOptions,
  ).catch(() => false);
  if (
    !activated ||
    (options.awaitReady === true && (await opened.ready) === null)
  ) {
    const reason =
      useBrowserStore.getState().worktrees[`${projectId}/${worktreeId}`]
        ?.browsers[opened.browserId]?.lastError;
    if (reason) options.onFailure?.(extractIpcErrorMessage(reason));
    const { discardOpenedBrowser } =
      await import('@/lib/panels/browser-panel-sync');
    await discardOpenedBrowser(projectId, worktreeId, opened.browserId);
    return null;
  }
  return opened.browserId;
}
