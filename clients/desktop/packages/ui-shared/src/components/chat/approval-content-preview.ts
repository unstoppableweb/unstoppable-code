import type { ApprovalPromptRequest } from '@canopy/protocol/approvals';

export const APPROVAL_CONTENT_PREVIEW_MAX_LINES = 8;
export const APPROVAL_CONTENT_PREVIEW_MAX_CHARS = 480;
export const APPROVAL_MENU_TARGET_MAX_CHARS = 64;

export interface ApprovalContentPreview {
  readonly text: string;
  readonly truncated: boolean;
}

export interface ApprovalContentPreviewLimits {
  readonly maxLines: number;
  readonly maxChars: number;
}

const DEFAULT_CONTENT_LIMITS: ApprovalContentPreviewLimits = {
  maxLines: APPROVAL_CONTENT_PREVIEW_MAX_LINES,
  maxChars: APPROVAL_CONTENT_PREVIEW_MAX_CHARS,
};

export function previewApprovalContent(
  content: string,
  limits: ApprovalContentPreviewLimits = DEFAULT_CONTENT_LIMITS,
): ApprovalContentPreview {
  const lines = content.split('\n');
  let text = content;
  let truncated = false;
  if (lines.length > limits.maxLines) {
    text = lines.slice(0, limits.maxLines).join('\n');
    truncated = true;
  }
  if (text.length > limits.maxChars) {
    text = text.slice(0, limits.maxChars);
    truncated = true;
  }
  return { text, truncated };
}

export function previewApprovalTargetLabel(
  label: string,
): ApprovalContentPreview {
  const newlineIndex = label.indexOf('\n');
  let text = newlineIndex === -1 ? label : label.slice(0, newlineIndex);
  let truncated = newlineIndex !== -1;
  if (text.length > APPROVAL_MENU_TARGET_MAX_CHARS) {
    text = text.slice(0, APPROVAL_MENU_TARGET_MAX_CHARS);
    truncated = true;
  }
  return { text, truncated };
}

export function appActionApprovalWords(
  pending: Pick<ApprovalPromptRequest, 'title' | 'description' | 'details'>,
): string | null {
  if (
    pending.details.kind !== 'tool' ||
    pending.details.presentation !== 'app-action'
  )
    return null;
  return pending.description
    ? `${pending.title} ${pending.description}`
    : pending.title;
}

function approvalAnnouncementContext(
  details: ApprovalPromptRequest['details'],
): string {
  switch (details.kind) {
    case 'command':
      return details.command;
    case 'file-write':
      return details.displayPath ?? details.path ?? '';
    case 'mcp':
      return `${details.server}: ${details.tool}`;
    case 'network':
      return details.host;
    case 'tool':
      return details.displayPath ?? details.path ?? details.toolName;
    case 'browser-upload':
      return `To ${details.origin}`;
    case 'browser-file-request':
      return `For ${details.origin}`;
    case 'agent-secret-use':
      return details.command ?? details.path ?? details.tool;
    default:
      return '';
  }
}

export function approvalAnnouncementText(
  pending: Pick<ApprovalPromptRequest, 'title' | 'description' | 'details'>,
): string {
  const words = appActionApprovalWords(pending);
  if (words !== null)
    return `Approval needed: ${previewApprovalContent(words).text}`;
  const titlePreview = previewApprovalTargetLabel(pending.title);
  const title = `Approval needed: ${titlePreview.text}${titlePreview.truncated ? '…' : ''}`;
  const context = approvalAnnouncementContext(pending.details).trim();
  if (!context) return title;
  const preview = previewApprovalTargetLabel(context);
  return `${title}. ${preview.text}${preview.truncated ? '…' : ''}`;
}
