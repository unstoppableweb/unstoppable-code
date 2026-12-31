import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';

export type VisibleMessagePart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'watcher';
      readonly text: string;
      readonly watcherFired: ChatWatcherFiredInfo;
    }
  | {
      readonly kind: 'steering_request';
      readonly text: string;
      readonly requestedBy?: string;
    }
  | { readonly kind: 'hidden' };

const SYSTEM_INSTRUCTION_PATTERN =
  /<system_instruction>[\s\S]*?(?:<\/system_instruction>|$)/gi;
const WATCHER_EVENT_PATTERN =
  /<([a-z][a-z0-9]*)_watcher_event>([\s\S]*?)<\/\1_watcher_event>/i;
const WATCHER_DELETED_PATTERN =
  /<([a-z][a-z0-9]*)_watcher_deleted>([\s\S]*?)<\/\1_watcher_deleted>/i;
const SUBORDINATE_REQUEST_PATTERN =
  /<subordinate_request>([\s\S]*?)<\/subordinate_request>/i;
const SUBORDINATE_SENDER_PATTERN =
  /A managed subordinate \((.*?)\) requested steering/;
const DELEGATION_FINISHED_WATCHER_KIND = 'Delegate finished';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePayload(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function payloadLabel(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  const label = payload?.['label'];
  return typeof label === 'string' && label.trim().length > 0
    ? label.trim()
    : undefined;
}

function watcherKind(payload: Record<string, unknown> | undefined): string {
  if (payload?.['kind'] === 'delegation_finished') {
    return DELEGATION_FINISHED_WATCHER_KIND;
  }
  const target = payload?.['target'];
  if (isRecord(target) && target['kind'] === 'managed_delegation') {
    return target['outcome'] === 'timeout'
      ? 'Delegate watch timed out'
      : 'Delegate watch completed';
  }
  return payloadLabel(payload) ?? 'Watcher';
}

function unescapeSubordinateText(text: string): string {
  return text
    .replace(/\\u003c/g, '<')
    .replace(/\\u003e/g, '>')
    .replace(/\\u0026/g, '&')
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n');
}

function hiddenBlockPart(block: string): VisibleMessagePart {
  const watcherEvent = WATCHER_EVENT_PATTERN.exec(block);
  if (watcherEvent) {
    const payload = parsePayload(watcherEvent[2] ?? '');
    return {
      kind: 'watcher',
      text: payloadLabel(payload) ?? '',
      watcherFired: { kind: watcherKind(payload) },
    };
  }
  const watcherDeleted = WATCHER_DELETED_PATTERN.exec(block);
  if (watcherDeleted) {
    const label = payloadLabel(parsePayload(watcherDeleted[2] ?? ''));
    return {
      kind: 'text',
      text: label ? `Watcher deleted: ${label}` : 'Watcher deleted',
    };
  }
  const subordinateRequest = SUBORDINATE_REQUEST_PATTERN.exec(block);
  if (subordinateRequest) {
    const sender = SUBORDINATE_SENDER_PATTERN.exec(block)?.[1];
    return {
      kind: 'steering_request',
      text: unescapeSubordinateText((subordinateRequest[1] ?? '').trim()),
      ...(sender ? { requestedBy: unescapeSubordinateText(sender) } : {}),
    };
  }
  return { kind: 'hidden' };
}

export function visibleMessageParts(
  text: string,
): readonly VisibleMessagePart[] {
  const parts: VisibleMessagePart[] = [];
  const pushText = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0) parts.push({ kind: 'text', text: trimmed });
  };
  let hidden = false;
  let cursor = 0;
  for (const match of Array.from(text.matchAll(SYSTEM_INSTRUCTION_PATTERN))) {
    pushText(text.slice(cursor, match.index));
    const part = hiddenBlockPart(match[0]);
    if (part.kind === 'hidden') hidden = true;
    else parts.push(part);
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return text.length > 0 ? [{ kind: 'text', text }] : [];
  pushText(text.slice(cursor));
  return parts.length === 0 && hidden ? [{ kind: 'hidden' }] : parts;
}

export function isVisiblePartShown(
  part: VisibleMessagePart,
  shownTexts: readonly string[],
): boolean {
  return (
    part.kind === 'text' &&
    shownTexts.some((shown) => shown.trim() === part.text.trim())
  );
}

export function subagentPromptAuthoredText(
  prompt: string,
  authoredTexts: readonly string[],
): string | undefined {
  const part = visibleMessageParts(prompt).find((candidate) =>
    isVisiblePartShown(candidate, authoredTexts),
  );
  return part?.kind === 'text' ? part.text : undefined;
}

export function subordinateSteeringRequest(
  text: string,
): { readonly text: string; readonly requestedBy?: string } | undefined {
  const parts = visibleMessageParts(text);
  const [part] = parts;
  if (parts.length !== 1 || part?.kind !== 'steering_request') return undefined;
  return part.requestedBy
    ? { text: part.text, requestedBy: part.requestedBy }
    : { text: part.text };
}
