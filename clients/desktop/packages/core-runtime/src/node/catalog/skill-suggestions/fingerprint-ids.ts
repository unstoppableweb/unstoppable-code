export interface TurnFingerprint {
  kind: 'turn';
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  auditEntryId?: string;
  partition: string;
  createdAt: number;
  day: string;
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

export function turnMatchId(row: {
  projectId: string;
  chatId: string;
  userMessageId: string;
}): string {
  return JSON.stringify([row.projectId, row.chatId, row.userMessageId]);
}

export function chainMatchId(row: {
  projectId: string;
  chatId: string;
}): string {
  return JSON.stringify([row.projectId, row.chatId, '#chain']);
}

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

export function localDay(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
