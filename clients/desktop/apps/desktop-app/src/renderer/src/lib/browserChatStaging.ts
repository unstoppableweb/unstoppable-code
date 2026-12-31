import {
  browserFailurePlace,
  failureDetails,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import type {
  BrowserConsoleEntry,
  BrowserNetworkEntry,
  BrowserRecordingResult,
} from '@canopy/desktop-shared/types';
import { useGitHubStore } from '@/stores/githubStore';
import {
  addPendingAttachmentsAndRefreshIndex,
  importChatAttachments,
  resolveActiveEditableChatTarget,
} from '@/lib/chatAttachments';
import { markInAppBrowserResourceAttachment } from '@/lib/browserPickAttachment';

const NO_CHAT_MESSAGE =
  "Couldn't attach this. Open a chat you can write in, then try again.";
const ATTACH_FAILED_MESSAGE = "Couldn't attach this to the chat.";

function reportAttachFailure(
  browserId: string,
  retry: () => Promise<unknown>,
  caught?: { readonly error: unknown },
): void {
  raiseActionFailure(browserFailurePlace(browserId), {
    source: 'browser-attach-to-chat',
    message: caught ? ATTACH_FAILED_MESSAGE : NO_CHAT_MESSAGE,
    ...(caught ? failureDetails(caught.error) : {}),
    retry,
  });
}

function compactTimestamp(epochMs: number): string {
  const parsed = new Date(epochMs);
  if (Number.isNaN(parsed.getTime())) {
    return 'unknown';
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${parsed.getUTCFullYear()}${pad(parsed.getUTCMonth() + 1)}` +
    `${pad(parsed.getUTCDate())}-${pad(parsed.getUTCHours())}` +
    `${pad(parsed.getUTCMinutes())}${pad(parsed.getUTCSeconds())}`
  );
}

export function buildBrowserRecordingMarkdown(
  result: BrowserRecordingResult,
  capturedAtMs: number,
): { markdownFilename: string; markdown: string } {
  const lines: string[] = [];
  lines.push('# Browser Recording');
  lines.push('');
  lines.push(`Steps: ${result.steps.length}`);
  lines.push('');
  lines.push('## Playwright Script');
  lines.push('');
  lines.push('```ts');
  lines.push(result.playwrightScript);
  lines.push('```');
  lines.push('');
  return {
    markdownFilename: `browser-recording-${compactTimestamp(capturedAtMs)}.md`,
    markdown: lines.join('\n'),
  };
}

export function buildBrowserConsoleMarkdown(
  entry: BrowserConsoleEntry,
  capturedAtMs: number,
): { markdownFilename: string; markdown: string } {
  const location =
    entry.url !== undefined
      ? `${entry.url}${entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ''}${
          entry.columnNumber !== undefined ? `:${entry.columnNumber}` : ''
        }`
      : 'unknown';
  const lines: string[] = [];
  lines.push('# Browser Console Entry');
  lines.push('');
  lines.push(`Level: ${entry.level}`);
  lines.push(`Source: ${location}`);
  lines.push(`Captured: ${new Date(entry.timestamp).toISOString()}`);
  lines.push('');
  lines.push('## Message');
  lines.push('');
  lines.push('```text');
  lines.push(entry.text);
  lines.push('```');
  lines.push('');
  return {
    markdownFilename: `browser-console-${compactTimestamp(capturedAtMs)}.md`,
    markdown: lines.join('\n'),
  };
}

export function buildBrowserNetworkMarkdown(
  entry: BrowserNetworkEntry,
  capturedAtMs: number,
): { markdownFilename: string; markdown: string } {
  const lines: string[] = [];
  lines.push('# Browser Network Entry');
  lines.push('');
  lines.push(`Method: ${entry.method || 'GET'}`);
  lines.push(`URL: ${entry.url || '(unknown URL)'}`);
  lines.push(
    `Status: ${
      entry.failed
        ? `failed${entry.errorText ? ` (${entry.errorText})` : ''}`
        : (entry.status ?? 'pending')
    }`,
  );
  if (entry.statusText) lines.push(`Status text: ${entry.statusText}`);
  if (entry.resourceType) lines.push(`Resource type: ${entry.resourceType}`);
  if (entry.mimeType) lines.push(`MIME type: ${entry.mimeType}`);
  if (entry.durationMs !== undefined) {
    lines.push(`Duration: ${Math.round(entry.durationMs)} ms`);
  }
  if (entry.fromCache) lines.push('From cache: true');
  lines.push(`Captured: ${new Date(entry.timestamp).toISOString()}`);
  lines.push('');
  return {
    markdownFilename: `browser-network-${compactTimestamp(capturedAtMs)}.md`,
    markdown: lines.join('\n'),
  };
}

async function stageBrowserMarkdownAttachment(options: {
  browserId: string;
  markdownFilename: string;
  markdown: string;
  successMessage: string;
}): Promise<boolean> {
  const toast = useGitHubStore.getState().addToast;
  const pendingTarget = resolveActiveEditableChatTarget();
  if (!pendingTarget) {
    reportAttachFailure(options.browserId, () =>
      stageBrowserMarkdownAttachment(options),
    );
    return false;
  }
  const target = {
    projectId: pendingTarget.projectId,
    worktreeId: pendingTarget.worktreeId,
  };
  try {
    const imported = await importChatAttachments(
      target,
      [],
      [
        {
          filename: options.markdownFilename,
          data: new TextEncoder().encode(options.markdown),
        },
      ],
    );
    addPendingAttachmentsAndRefreshIndex(
      target,
      imported.map(markInAppBrowserResourceAttachment),
      undefined,
      pendingTarget,
    );
    toast(options.successMessage, 'success');
    return true;
  } catch (error) {
    reportAttachFailure(
      options.browserId,
      () => stageBrowserMarkdownAttachment(options),
      { error },
    );
    return false;
  }
}

export async function stageBrowserRecording(
  browserId: string,
  result: BrowserRecordingResult,
): Promise<boolean> {
  const { markdownFilename, markdown } = buildBrowserRecordingMarkdown(
    result,
    Date.now(),
  );
  return stageBrowserMarkdownAttachment({
    browserId,
    markdownFilename,
    markdown,
    successMessage: 'Recording attached to chat draft.',
  });
}

export async function stageBrowserConsoleEntry(
  browserId: string,
  entry: BrowserConsoleEntry,
): Promise<boolean> {
  const { markdownFilename, markdown } = buildBrowserConsoleMarkdown(
    entry,
    Date.now(),
  );
  return stageBrowserMarkdownAttachment({
    browserId,
    markdownFilename,
    markdown,
    successMessage: 'Console entry attached to chat draft.',
  });
}

export async function stageBrowserNetworkEntry(
  browserId: string,
  entry: BrowserNetworkEntry,
): Promise<boolean> {
  const { markdownFilename, markdown } = buildBrowserNetworkMarkdown(
    entry,
    Date.now(),
  );
  return stageBrowserMarkdownAttachment({
    browserId,
    markdownFilename,
    markdown,
    successMessage: 'Network entry attached to chat draft.',
  });
}

export async function stageBrowserScreenshot(
  browserId: string,
  attachmentPath: string,
  onAttached: () => void,
): Promise<boolean> {
  const toast = useGitHubStore.getState().addToast;
  const pendingTarget = resolveActiveEditableChatTarget();
  if (!pendingTarget) {
    reportAttachFailure(browserId, () =>
      stageBrowserScreenshot(browserId, attachmentPath, onAttached),
    );
    return false;
  }
  const target = {
    projectId: pendingTarget.projectId,
    worktreeId: pendingTarget.worktreeId,
  };
  try {
    const imported = await importChatAttachments(target, [attachmentPath]);
    addPendingAttachmentsAndRefreshIndex(
      target,
      imported.map(markInAppBrowserResourceAttachment),
      undefined,
      pendingTarget,
    );
    toast('Screenshot attached to chat draft.', 'success');
    onAttached();
    return true;
  } catch (error) {
    reportAttachFailure(
      browserId,
      () => stageBrowserScreenshot(browserId, attachmentPath, onAttached),
      { error },
    );
    return false;
  }
}

export async function stageBrowserDownload(
  browserId: string,
  attachPath: string,
  fileName: string,
): Promise<boolean> {
  const toast = useGitHubStore.getState().addToast;
  const pendingTarget = resolveActiveEditableChatTarget();
  if (!pendingTarget) {
    reportAttachFailure(browserId, () =>
      stageBrowserDownload(browserId, attachPath, fileName),
    );
    return false;
  }
  const target = {
    projectId: pendingTarget.projectId,
    worktreeId: pendingTarget.worktreeId,
  };
  try {
    const imported = await importChatAttachments(target, [attachPath]);
    addPendingAttachmentsAndRefreshIndex(
      target,
      imported.map(markInAppBrowserResourceAttachment),
      undefined,
      pendingTarget,
    );
    toast(`${fileName} attached to chat draft.`, 'success');
    return true;
  } catch (error) {
    reportAttachFailure(
      browserId,
      () => stageBrowserDownload(browserId, attachPath, fileName),
      { error },
    );
    return false;
  }
}
