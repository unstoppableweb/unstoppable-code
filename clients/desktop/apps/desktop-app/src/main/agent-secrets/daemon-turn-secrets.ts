import {
  codexCommandsNeedApp,
  readChatSecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import type { ApprovalMode } from '@canopy/execution-engine/types/approvals';
import { resolvePersistedApprovalMode } from '../approvals/approval-rule-sources';
import { boundingApprovalMode } from '../approvals/live-approval-modes';
import { getDataDir } from '../lib/paths';
import type { ChatSecretScope } from './chat-secret-store';

export interface TurnWithSecrets {
  readonly agent: string;
  readonly executionContext?: string;
  readonly askedMode?: ApprovalMode;
  readonly savedMode: ApprovalMode | 'unread' | undefined;
}

async function startsInFullAccess(
  { projectId, worktreeId, chatId }: ChatSecretScope,
  { askedMode, savedMode }: Pick<TurnWithSecrets, 'askedMode' | 'savedMode'>,
): Promise<boolean> {
  if (askedMode !== undefined && askedMode !== 'full-access') return false;
  if (savedMode === 'unread') return true;
  const saved = await resolvePersistedApprovalMode(
    projectId,
    worktreeId,
    savedMode,
  );
  return (
    boundingApprovalMode(
      projectId,
      worktreeId,
      chatId,
      narrowApprovalMode(saved, askedMode),
    ) === 'full-access'
  );
}

async function namesTheAppHolds(): Promise<string[] | undefined> {
  const { getChatSecretStore } = await import('./chat-secret-store');
  const { readable, values } = await getChatSecretStore().guardState();
  return readable ? values.map(({ name }) => name) : undefined;
}

export async function commandsGetSecrets(
  { projectId, worktreeId, chatId }: ChatSecretScope,
  turn: Pick<TurnWithSecrets, 'askedMode' | 'savedMode'>,
): Promise<boolean> {
  const scope: ChatSecretScope = { projectId, worktreeId, chatId };
  const { current } = await readChatSecretPresence({
    dataRoot: getDataDir(),
    scope,
  });
  return current !== 'absent' && (await startsInFullAccess(scope, turn));
}

export async function daemonTakesTurnWithSecrets(
  { projectId, worktreeId, chatId }: ChatSecretScope,
  turn: TurnWithSecrets,
): Promise<boolean> {
  const { agent, executionContext } = turn;
  const onCodex = agent === 'codex';
  if (
    !onCodex &&
    agent !== 'copilot' &&
    agent !== 'cursor' &&
    agent !== 'opencode'
  )
    return true;
  const scope: ChatSecretScope = { projectId, worktreeId, chatId };
  if (onCodex) {
    const { daemonHidesSavedSecrets } = await import('./daemon-guard-feed');
    if (!(await daemonHidesSavedSecrets(scope))) return false;
  }
  const dataRoot = getDataDir();
  const { current } = await readChatSecretPresence({ dataRoot, scope });
  if (current === 'absent') return true;
  if (executionContext !== undefined && executionContext !== 'personal')
    return false;
  return (
    !onCodex ||
    !(await codexCommandsNeedApp({ dataRoot, scope }, namesTheAppHolds)) ||
    !(await startsInFullAccess(scope, turn))
  );
}
