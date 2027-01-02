import { CanopyOperationError } from '@canopy/core-runtime';
import type { DaemonChatTurnAttemptKey } from './chat-turn-launch';
import type { QueuedToolsOnPorts } from './queued-tools-on';

export type CoworkTurnLeft = 'secrets_present' | 'work_left_in_app';

export const COWORK_TURN_NOT_CONTINUED: Readonly<
  Record<CoworkTurnLeft, string>
> = {
  secrets_present:
    "Couldn't continue because this chat's saved secrets can't be used here. Send a new message to go on.",
  work_left_in_app:
    "Couldn't continue because some of your Claude Code skills, plugins or settings can't be used here. Send a new message to go on.",
};

export const isCoworkTurnLeft = (reason: unknown): reason is CoworkTurnLeft =>
  reason === 'secrets_present' || reason === 'work_left_in_app';

export function coworkTurnNotContinuedShown(
  error: unknown,
): string | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  return Object.values(COWORK_TURN_NOT_CONTINUED).find(
    (message) => message === error.payload.message,
  );
}

export type CoworkSecretsCheck = (
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  model: string | null,
  givenNone?: boolean,
) => Promise<boolean>;

export async function passesCoworkSecrets(
  { secrets, ambientTurn }: Pick<QueuedToolsOnPorts, 'secrets' | 'ambientTurn'>,
  givenNone?: boolean,
): Promise<boolean> {
  try {
    const read = await secrets(givenNone);
    if (
      !read ||
      (!read.guarded && read.states.some((state) => state !== 'absent')) ||
      (givenNone && read.states.includes('unknown'))
    )
      return false;
    return (await ambientTurn?.(givenNone)) === 'no';
  } catch {
    return false;
  }
}

async function holdsCoworkSecrets(
  { secrets, ambientTurn }: Pick<QueuedToolsOnPorts, 'secrets' | 'ambientTurn'>,
  givenNone: boolean,
): Promise<boolean> {
  const read = await secrets(givenNone);
  if (!read || read.states.includes('unknown')) return false;
  const ambient = await ambientTurn?.(givenNone);
  return (
    ambient === 'yes' ||
    (ambient === 'no' && !read.guarded && read.states.includes('present'))
  );
}

export async function coworkTurnLeftInApp(
  { scope, chatId }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  turn: {
    readonly mayRunClaude: boolean;
    readonly startsServers: boolean;
    readonly attended: boolean;
    readonly fullAccess: boolean;
    readonly givenNoSecrets: boolean;
    readonly onUnread?: () => void;
  },
  ports: QueuedToolsOnPorts,
): Promise<CoworkTurnLeft | undefined> {
  if (!(await passesCoworkSecrets(ports, turn.givenNoSecrets))) {
    if (
      turn.onUnread &&
      !(await holdsCoworkSecrets(ports, turn.givenNoSecrets))
    )
      turn.onUnread();
    return 'secrets_present';
  }
  if (!turn.mayRunClaude) return undefined;
  const needsMain = await ports.claudeSetupNeedsMain?.(
    { workspaceId: scope.projectId, worktreeId: scope.worktreeId, chatId },
    {
      startsServers: turn.startsServers,
      attended: turn.attended,
      fullAccess: turn.fullAccess,
      ...(turn.onUnread && { onUnread: turn.onUnread }),
    },
  );
  return needsMain === false ? undefined : 'work_left_in_app';
}
