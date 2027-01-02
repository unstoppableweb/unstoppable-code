export { CHAT_CUSTOM_TITLE_MAX_LENGTH } from './canopy-core/common';

export interface ChatDisplayLabelInput {
  readonly customTitle?: string;
  readonly title?: string;
  readonly description?: string;
  readonly liveTitle?: string;
  readonly fallback: string;
}

function normalizeLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function isPlaceholderLabel(value: string | undefined): boolean {
  const normalized = normalizeLabel(value)?.toLowerCase();
  return normalized === undefined || normalized === 'new chat';
}

export function chatDisplayLabel(input: ChatDisplayLabelInput): string {
  const customTitle = normalizeLabel(input.customTitle);
  if (customTitle !== undefined) return customTitle;
  const description = normalizeLabel(input.description);
  if (description !== undefined && !isPlaceholderLabel(description)) {
    return description;
  }
  const liveTitle = normalizeLabel(input.liveTitle);
  if (liveTitle !== undefined && !isPlaceholderLabel(liveTitle)) {
    return liveTitle;
  }
  const title = normalizeLabel(input.title);
  if (title !== undefined && !isPlaceholderLabel(title)) {
    return title;
  }
  return description ?? liveTitle ?? title ?? input.fallback;
}

export interface ChatTabLabelFields {
  readonly customTitle?: string;
  readonly title: string;
  readonly description?: string;
}

export function chatTabLabel(tab: ChatTabLabelFields): string {
  return normalizeLabel(tab.customTitle) ?? tab.description ?? tab.title;
}

export function chatTitleWords(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{M}\p{N}\s.+#/'’-]/gu, ' ')
    .replace(/(^|\s)[.+#/'’-]+/gu, '$1')
    .replace(/[./'’-]+(?=\s|$)/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
