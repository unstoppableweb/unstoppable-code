/**
 * Fingerprint shapes and match ids for repeat-task skill suggestions
 * (CAN-385), shared by Electron main's recorder and scanner and core-daemon's
 * suggestion state (CAN-9911). Moved from main's fingerprint-store.ts.
 */
export interface TurnFingerprint {
  kind: 'turn';
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** Transcript row id of the user message; the live and backfill paths agree. */
  userMessageId: string;
  auditEntryId?: string;
  partition: string;
  createdAt: number;
  /** Local `YYYY-MM-DD` at record time; "different days" compares this. */
  day: string;
  /** Redacted, at most {@link MAX_PROMPT_EXCERPT_CHARS} characters. */
  excerpt: string;
  tokens: string[];
  tools: string[];
  status: string;
}

export interface ChatChainFingerprint {
  kind: 'chat_chain';
  projectId: string;
  worktreeId: string;
  chatId: string;
  partition: string;
  /** Ordered skill names invoked across the chat's eligible turns. */
  skills: string[];
  lastActivityAt: number;
  day: string;
}

export type FingerprintRow = TurnFingerprint | ChatChainFingerprint;

export function turnRowKey(row: {
  chatId: string;
  userMessageId: string;
}): string {
  return JSON.stringify([row.chatId, row.userMessageId]);
}

/** Stable id of a turn inside suggestion state; carries its workspace. */
export function turnMatchId(row: {
  projectId: string;
  chatId: string;
  userMessageId: string;
}): string {
  return JSON.stringify([row.projectId, row.chatId, row.userMessageId]);
}

/** Chain matches count once per chat. */
export function chainMatchId(row: {
  projectId: string;
  chatId: string;
}): string {
  return JSON.stringify([row.projectId, row.chatId, '#chain']);
}

/** Workspace and chat of a match id; an unparseable id is its own chat. */
export function matchIdChatKey(id: string): string {
  try {
    const parsed: unknown = JSON.parse(id);
    return Array.isArray(parsed) ? JSON.stringify(parsed.slice(0, 2)) : id;
  } catch {
    return id;
  }
}

export function matchIdProjectId(id: string): string | null {
  try {
    const parsed: unknown = JSON.parse(id);
    return Array.isArray(parsed) && typeof parsed[0] === 'string'
      ? parsed[0]
      : null;
  } catch {
    return null;
  }
}

/** Local calendar day for `timestamp`, as `YYYY-MM-DD`. */
export function localDay(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
