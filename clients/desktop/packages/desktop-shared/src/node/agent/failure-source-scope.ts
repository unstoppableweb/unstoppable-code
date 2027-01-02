export interface FailureSourceScope {
  readonly parent_tool_use_id?: string;
  readonly thread_id?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readFailureSourceScope(source: unknown): FailureSourceScope {
  if (!isRecord(source)) return {};
  const parentToolUseId = readNonEmptyString(source, 'parent_tool_use_id');
  if (parentToolUseId) return { parent_tool_use_id: parentToolUseId };
  const event =
    source.type === 'codex' && isRecord(source.event) ? source.event : source;
  const threadId =
    readNonEmptyString(event, 'thread_id') ??
    readNonEmptyString(event, 'threadId');
  return threadId ? { thread_id: threadId } : {};
}

export function withFailureSourceScope<T>(notice: T, source: unknown): T {
  if (!isRecord(notice)) return notice;
  const turnId = isRecord(source)
    ? readNonEmptyString(source, 'canopy_turn_user_message_id')
    : undefined;
  return {
    ...notice,
    ...readFailureSourceScope(source),
    ...(turnId ? { canopy_turn_user_message_id: turnId } : {}),
  };
}

export function scopeDerivedNotices<R>(
  emit: (event: unknown) => R,
  source: unknown,
): (event: unknown) => R {
  return (event) => emit(withFailureSourceScope(event, source));
}
