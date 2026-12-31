import {
  CHAT_LABEL,
  WORKTREE_LABEL,
  WORKTREE_UNIT_LABEL,
} from '@canopy/protocol';
import type {
  ExternalProjectCandidate,
  ExternalProjectProvider,
  ExternalProjectSessionSummary,
} from '@canopy/desktop-shared/types';

export const CODE_PROJECT_LABEL = `${WORKTREE_LABEL} project`;
export const COWORK_PROJECT_LABEL = `${CHAT_LABEL} project`;

export const CODE_CHAT_DESTINATION_NOTE = `Chats from ${CODE_PROJECT_LABEL}s open in a new ${WORKTREE_UNIT_LABEL.toLowerCase()}, so commit and push your work before you import.`;

export const IMPORT_SAFETY_NOTE = `Your folders stay put and nothing changes until you say so. ${CODE_CHAT_DESTINATION_NOTE}`;

export const providerDisplayName: Record<ExternalProjectProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  t3code: 'T3 Code',
  opencode: 'OpenCode',
};

export function importedChatNoticeTitle(
  provider: ExternalProjectProvider,
): string {
  const name: string | undefined = providerDisplayName[provider];
  return name ? `Imported from ${name}` : 'Imported chat';
}

export const IMPORT_SOURCE_ORDER: readonly ExternalProjectProvider[] = [
  'claude',
  'codex',
  't3code',
  'opencode',
];

export const OTHER_TOOLS_LABEL = 'other tools';

export function orderedSources(
  providers: Iterable<ExternalProjectProvider>,
): ExternalProjectProvider[] {
  const present = new Set(providers);
  return IMPORT_SOURCE_ORDER.filter((provider) => present.has(provider));
}

export function detectedSources(
  detected: Readonly<Record<ExternalProjectProvider, boolean>> | undefined,
): ExternalProjectProvider[] {
  if (!detected) return [];
  return IMPORT_SOURCE_ORDER.filter((provider) => detected[provider]);
}

export function importSourcesLabel(
  detected: Iterable<ExternalProjectProvider>,
): string {
  const names = orderedSources(detected).map(
    (provider) => providerDisplayName[provider],
  );
  return names.length === 0 || names.length > 2
    ? OTHER_TOOLS_LABEL
    : names.join(' and ');
}

export function importSourcesList(
  providers: Iterable<ExternalProjectProvider>,
  conjunction: 'and' | 'or',
): string {
  const names = orderedSources(providers).map(
    (provider) => providerDisplayName[provider],
  );
  if (names.length <= 2) return names.join(` ${conjunction} `);
  const last = names.pop() ?? '';
  return `${names.join(', ')}, ${conjunction} ${last}`;
}

function labelled(noun: string, label: string): string {
  return label === OTHER_TOOLS_LABEL
    ? `${noun} from ${OTHER_TOOLS_LABEL}`
    : `${label} ${noun}`;
}

export function sourceProjects(label: string): string {
  return labelled('projects', label);
}

export function sourceData(label: string): string {
  return labelled('data', label);
}

export function chatCountLabel(count: number): string {
  return count === 1 ? '1 chat' : `${count} chats`;
}

const MAX_LISTED_CHAT_TITLES = 3;

export const HISTORY_ONLY = 'history only';

export const HISTORY_ONLY_TAG =
  HISTORY_ONLY.charAt(0).toUpperCase() + HISTORY_ONLY.slice(1);

export function importChatsLabel(candidate: ExternalProjectCandidate): string {
  const fresh = candidate.importableSessionCount;
  if (fresh >= candidate.sessionCount) return 'Import chats';
  return fresh === 1 ? 'Import 1 new chat' : `Import ${fresh} new chats`;
}

export const HISTORY_ONLY_EXPLANATION =
  'History-only chats import as read-only messages';

function isHistoryOnly(session: ExternalProjectSessionSummary): boolean {
  return !session.continuable;
}

export interface ChatTierCounts {
  readonly archived: number;
  readonly historyOnly: number;
  readonly continuing: number;
}

export function chatTierCounts(
  candidate: ExternalProjectCandidate,
): ChatTierCounts | null {
  if (candidate.sessions.length < candidate.sessionCount) return null;
  const historyOnly = candidate.sessions.filter(isHistoryOnly).length;
  return {
    archived: candidate.sessions.filter((session) => session.archived === true)
      .length,
    historyOnly,
    continuing: candidate.sessions.length - historyOnly,
  };
}

const HOME_ROOT =
  /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[/\\]|$)/;

export function shortLocation(rootPath: string): string {
  return rootPath.replace(HOME_ROOT, '~');
}

export function tierNote(counts: ChatTierCounts | null): string | null {
  if (!counts) return null;
  const parts: string[] = [];
  if (counts.historyOnly > 0 && counts.continuing === 0) {
    parts.push(`All chats import as ${HISTORY_ONLY}`);
  } else if (counts.historyOnly > 0) {
    parts.push(
      `${counts.continuing} ${counts.continuing === 1 ? 'continues' : 'continue'} in place`,
      `${counts.historyOnly} ${counts.historyOnly === 1 ? 'imports' : 'import'} as ${HISTORY_ONLY}`,
    );
  }
  if (counts.archived > 0) parts.push(`${counts.archived} archived`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface ListedChat {
  readonly title: string;
  readonly historyOnly: boolean;
}

export function listedChats(
  candidate: ExternalProjectCandidate,
): { readonly chats: ListedChat[]; readonly more: number } | null {
  const seen = new Set<string>();
  const chats: ListedChat[] = [];
  for (const session of candidate.sessions) {
    const title = session.title?.trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    chats.push({ title, historyOnly: isHistoryOnly(session) });
    if (chats.length === MAX_LISTED_CHAT_TITLES) break;
  }
  if (chats.length === 0) return null;
  return { chats, more: Math.max(0, candidate.sessionCount - chats.length) };
}
