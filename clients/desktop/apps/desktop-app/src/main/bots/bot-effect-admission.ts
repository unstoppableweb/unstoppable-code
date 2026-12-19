import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  botIdForProjectId,
  isBotId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  ADVISOR_ACCESS_DISABLED,
  ADVISOR_ACCESS_DISABLED_MESSAGE,
  getAppAdvisorProjectAgentAccessRevision,
} from '../lib/app-advisor-project-agent-access';
import { getCodeReviewTarget } from '../lib/code-review-registry';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { getPlanExploreTarget } from '../lib/plan-explore-registry';
import { validateId } from '../lib/validation';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { DiscoveryError } from '../project-discovery/errors';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import type { BotAccessContext } from '../project-discovery/bots/target';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './store-runtime';

type PrimaryExpectation = { chatId: string | null; revision: number };

export interface BotEffectFence {
  readonly botId: string;
  readonly primary?: PrimaryExpectation;
}

const nonBotTargetBrand: unique symbol = Symbol('NonBotTarget');
const defaultBotTargetBrand: unique symbol = Symbol('DefaultBotTarget');
const systemMaintenanceTargetBrand: unique symbol = Symbol(
  'SystemMaintenanceTarget',
);

export type NonBotTarget = {
  readonly projectId: string;
  readonly [nonBotTargetBrand]: true;
};

export type DefaultBotTarget = {
  readonly projectId: typeof APP_ADVISOR_PROJECT_ID;
  readonly [defaultBotTargetBrand]: true;
};

export type SystemMaintenanceTarget = {
  readonly [systemMaintenanceTargetBrand]: true;
};

type SystemMaintenanceEffectTarget = {
  kind: 'system_maintenance';
  target: SystemMaintenanceTarget;
};

export type BotEffectTarget =
  | { kind: 'bot'; botId: Exclude<BotId, typeof APP_ADVISOR_BOT_ID> }
  | { kind: 'default_bot'; target: DefaultBotTarget }
  | { kind: 'non_bot'; target: NonBotTarget }
  | { kind: 'unresolved' };

export function resolveBotEffectTarget(
  target: { botId: string } | { projectId: string },
): BotEffectTarget;
export function resolveBotEffectTarget(target: {
  kind: 'system_maintenance';
}): SystemMaintenanceEffectTarget;
export function resolveBotEffectTarget(
  target:
    | { botId: string }
    | { projectId: string }
    | { kind: 'system_maintenance' },
): BotEffectTarget | SystemMaintenanceEffectTarget {
  if ('botId' in target) {
    const { botId } = target;
    if (typeof botId !== 'string' || !isBotId(botId))
      return { kind: 'unresolved' };
    if (botId === APP_ADVISOR_BOT_ID)
      return {
        kind: 'default_bot',
        target: {
          projectId: APP_ADVISOR_PROJECT_ID,
          [defaultBotTargetBrand]: true,
        },
      };
    return { kind: 'bot', botId };
  }

  if (!('projectId' in target))
    return target.kind === 'system_maintenance'
      ? {
          kind: 'system_maintenance',
          target: { [systemMaintenanceTargetBrand]: true },
        }
      : { kind: 'unresolved' };

  const { projectId } = target;
  try {
    validateId(projectId, 'projectId');
  } catch {
    return { kind: 'unresolved' };
  }
  const botId = botIdForProjectId(projectId);
  if (botId === APP_ADVISOR_BOT_ID)
    return {
      kind: 'default_bot',
      target: {
        projectId: APP_ADVISOR_PROJECT_ID,
        [defaultBotTargetBrand]: true,
      },
    };
  if (botId !== null) return { kind: 'bot', botId };
  if (projectId.startsWith(BOT_PROJECT_ID_PREFIX))
    return { kind: 'unresolved' };
  return { kind: 'non_bot', target: { projectId, [nonBotTargetBrand]: true } };
}

export interface BotEffectAdmission {
  refresh(): Promise<void>;
  readonly assertCurrent: () => true;
  readonly botFences?: readonly BotEffectFence[];
  withBot(
    botId: string | undefined,
    primary?: PrimaryExpectation,
  ): BotEffectAdmission;
}

export interface BotAdmissionCapture extends BotEffectAdmission {
  access: BotAccessContext;
}

function accessRefusal(): DiscoveryError {
  return new DiscoveryError(
    ADVISOR_ACCESS_DISABLED,
    ADVISOR_ACCESS_DISABLED_MESSAGE,
  );
}

async function ownerWorkspaceId(target: {
  projectId: string;
  worktreeId: string;
}): Promise<string | null> {
  const resolved =
    target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
      ? await getPlanExploreTarget(target.worktreeId)
      : target.projectId === CODE_REVIEW_CHAT_PROJECT_ID
        ? await getCodeReviewTarget(target.worktreeId)
        : target;
  if (!resolved) throw accessRefusal();
  if (isBotProjectId(resolved.projectId)) return null;
  if (resolved.projectId === STANDALONE_CHAT_PROJECT_ID) {
    if (!resolved.worktreeId) throw accessRefusal();
    return resolveCoworkWorkspaceId(resolved.worktreeId);
  }
  return resolved.projectId;
}

/**
 * The owner workspace's manifest as core's manifest repository reads it, so a
 * replaced or rewritten `workspace.json` refuses the effect. An absent or
 * unreadable manifest refuses too.
 */
async function ownerIdentity(workspaceId: string): Promise<string> {
  try {
    const { getWorkspaceManifestRepository } =
      await import('../lib/workspace-persistence');
    const manifest = await getWorkspaceManifestRepository().read(workspaceId);
    if (manifest.authority === 'ok') return manifest.raw;
  } catch {
    // Refused below.
  }
  throw accessRefusal();
}

function makeAdmission(
  refresh: () => Promise<void>,
  assertAccess: () => void,
  botId?: string,
  primary?: PrimaryExpectation,
  inheritedFences: readonly BotEffectFence[] = [],
): BotEffectAdmission {
  const botFences: readonly BotEffectFence[] =
    botId !== undefined &&
    (botId !== APP_ADVISOR_BOT_ID || primary !== undefined)
      ? [
          ...inheritedFences,
          primary !== undefined
            ? {
                botId,
                primary: {
                  chatId: primary.chatId,
                  revision: primary.revision,
                },
              }
            : { botId },
        ]
      : inheritedFences;
  const assertCurrent = (): true => {
    assertAccess();
    if (botId !== undefined && botId !== APP_ADVISOR_BOT_ID) {
      const record = isBotsExperimentEnabled()
        ? getBotRegistryStore()
            .snapshot()
            .find((candidate) => candidate.botId === botId)
        : undefined;
      // BOTS-56: an archived Bot admits nothing. While it is archiving this
      // still admits, so the archive can delete the Bot's own watcher rows;
      // its turns are refused at dispatch (`assertCustomBotActive`).
      if (
        record?.kind !== 'custom' ||
        !isBotLive(record) ||
        (primary !== undefined &&
          (record.primaryChatId !== primary.chatId ||
            record.primaryRevision !== primary.revision))
      )
        throw new DiscoveryError('not_found', 'Bot was not found.');
    }
    // An effect bound to the Orchestrator's Primary (BOTS-20) holds only while
    // Bots are on and the registry still names that Primary at its revision.
    if (botId === APP_ADVISOR_BOT_ID && primary !== undefined) {
      const record = isBotsExperimentEnabled()
        ? getBotRegistryStore()
            .snapshot()
            .find((candidate) => candidate.botId === botId)
        : undefined;
      if (
        record?.primaryChatId !== primary.chatId ||
        record.primaryRevision !== primary.revision
      )
        throw new DiscoveryError(
          'not_found',
          'The target chat is not available.',
        );
    }
    return true;
  };
  return {
    refresh,
    assertCurrent,
    botFences,
    withBot: (nextBotId, nextPrimary) => {
      if (botId !== undefined && botId !== nextBotId) throw accessRefusal();
      return makeAdmission(
        refresh,
        assertCurrent,
        nextBotId,
        nextPrimary,
        botFences,
      );
    },
  };
}

export async function captureBotEffectAdmission(input: {
  caller: ProjectDiscoveryCaller;
  botId?: string;
  primary?: PrimaryExpectation;
}): Promise<BotAdmissionCapture> {
  const { botAccessAgent, requireBotAccess } =
    await import('../project-discovery/bots/target');
  const firstAccess = await requireBotAccess(input.caller);
  const agent = botAccessAgent(input.caller);
  const workspaceId = agent ? await ownerWorkspaceId(agent) : null;
  const ownerRevisionReader = workspaceId
    ? (await import('../lib/workspace-persistence')).getWorkspaceOwnerRevision
    : undefined;
  const readOwnerRevision = (): number =>
    workspaceId ? (ownerRevisionReader?.(workspaceId) ?? 0) : 0;
  const preferenceRevision = getAppAdvisorProjectAgentAccessRevision();
  const ownerRevision = readOwnerRevision();
  const identity = workspaceId ? await ownerIdentity(workspaceId) : undefined;
  const access = await requireBotAccess(input.caller);
  const assertAccess = (): void => {
    if (
      getWorkspaceContextService().accountEpoch() !== access.accountEpoch ||
      (workspaceId !== null &&
        (getAppAdvisorProjectAgentAccessRevision() !== preferenceRevision ||
          readOwnerRevision() !== ownerRevision))
    )
      throw accessRefusal();
  };
  const refresh = async (): Promise<void> => {
    if (
      workspaceId !== null &&
      ((agent !== null && (await ownerWorkspaceId(agent)) !== workspaceId) ||
        (await ownerIdentity(workspaceId)) !== identity)
    )
      throw accessRefusal();
  };
  if (firstAccess.accountEpoch !== access.accountEpoch) throw accessRefusal();
  const admission = makeAdmission(
    refresh,
    assertAccess,
    input.botId,
    input.primary,
  );
  await refresh();
  admission.assertCurrent();
  return { ...admission, access };
}

export function captureLocalBotEffectAdmission(
  botId?: string,
): BotEffectAdmission {
  const service = getWorkspaceContextService();
  const epoch = service.accountEpoch();
  return makeAdmission(
    () => Promise.resolve(),
    () => {
      if (epoch !== service.accountEpoch()) throw accessRefusal();
    },
    botId,
  );
}

export function combineBotEffectAdmissions(
  admissions: readonly BotEffectAdmission[],
): BotEffectAdmission | undefined {
  if (admissions.length === 0) return undefined;
  const combinedFences = admissions.flatMap(
    (admission) => admission.botFences ?? [],
  );
  return makeAdmission(
    async () => {
      for (const admission of admissions) await admission.refresh();
    },
    () => {
      for (const admission of admissions) admission.assertCurrent();
    },
    undefined,
    undefined,
    combinedFences,
  );
}

export async function admitBotEffect<Result>(
  admission: BotEffectAdmission,
  effect: (assertCurrent: () => true) => Result | Promise<Result>,
): Promise<Result> {
  if (!admission) throw accessRefusal();
  await admission.refresh();
  admission.assertCurrent();
  return effect(admission.assertCurrent);
}

export async function runNonBotEffect<Result>(
  _target: NonBotTarget,
  effect: () => Result | Promise<Result>,
): Promise<Result> {
  return effect();
}

export async function runDefaultBotEffect<Result>(
  _target: DefaultBotTarget,
  effect: () => Result | Promise<Result>,
): Promise<Result> {
  return effect();
}

export async function runSystemMaintenanceEffect<Result>(
  _target: SystemMaintenanceTarget,
  effect: () => Result | Promise<Result>,
): Promise<Result> {
  return effect();
}

export async function runResolvedBotEffect<Result>(
  target: Exclude<BotEffectTarget, { kind: 'unresolved' }>,
  admission: BotEffectAdmission | undefined,
  effect: (assertCurrent: () => true) => Result | Promise<Result>,
): Promise<Result> {
  if (target.kind === 'bot') {
    if (!admission) throw accessRefusal();
    return admitBotEffect(admission.withBot(target.botId), effect);
  }
  const run = (): Result | Promise<Result> =>
    admission ? admitBotEffect(admission, effect) : effect(() => true);
  if (target.kind === 'default_bot')
    return runDefaultBotEffect(target.target, run);
  return runNonBotEffect(target.target, run);
}
