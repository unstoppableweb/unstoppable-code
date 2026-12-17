import type {
  ChatSendMessageRequest,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { readBotTurnPluginSelections } from '../bots/bot-settings';
import { isBotsExperimentEnabled } from '../bots/gate';
import { readPreferencesFile } from '../lib/preferences-store';
import { botModeHarnessRefusal } from './bot-mode-gate';
import { messagingTurnGuidanceFor } from './messaging-turn-guidance';

type SessionShapePreferences = Pick<
  PreferencesData,
  | 'codexMultiAgentAppAdvisorEnabled'
  | 'codexMaxConcurrentSubagents'
  | 'appAdvisorPluginSelections'
>;

/** The switches an Orchestrator dispatch reads while it shapes its session. */
export interface OrchestratorSessionFlags {
  readonly botModesEnabled: boolean;
  readonly botsExperimentEnabled: boolean;
}

export interface OrchestratorTypedSteerDependencies {
  readonly readFlags: () => OrchestratorSessionFlags;
  readonly readPreferences: () => Promise<SessionShapePreferences>;
  readonly readMessagingGuidance: (
    request: ChatSendMessageRequest,
  ) => Promise<string | null>;
  readonly botModeRefusal: (
    request: ChatSendMessageRequest,
    executionHarness: string,
  ) => Promise<string | null> | null;
  /** The Bot's effective mode now; rejects when any part can't be read. */
  readonly readEffectiveMode: (botId: BotId) => Promise<BotMode>;
  /** The plugins the Bot gives a request that names none. */
  readonly readBotPlugins: (
    botId: BotId,
    preferences: SessionShapePreferences,
  ) => Promise<ChatTabPluginSelections>;
  /** A custom Bot's registry revision; rejects unless the Bot is active. */
  readonly readCustomBotRevision: (botId: BotId) => Promise<number>;
}

const HOST_DEPENDENCIES: OrchestratorTypedSteerDependencies = {
  readFlags: () => ({
    botModesEnabled: isBotModesEnabled(),
    botsExperimentEnabled: isBotsExperimentEnabled(),
  }),
  readPreferences: readPreferencesFile,
  readMessagingGuidance: (request) =>
    messagingTurnGuidanceFor(
      request.projectId,
      request.worktreeId,
      request.chatId,
    ),
  botModeRefusal: (request, executionHarness) =>
    botModeHarnessRefusal(request, executionHarness, { chatTurn: true }),
  readEffectiveMode: async (botId) => {
    const [{ getEffectiveBotMode }, { getWorkspaceScopingContext }] =
      await Promise.all([
        import('../bots/bot-mode'),
        import('../lib/workspace-context-service'),
      ]);
    // The context the identity block reads its mode in.
    const context = getWorkspaceScopingContext() ?? PERSONAL_WORKSPACE_CONTEXT;
    return (
      await getEffectiveBotMode(botId, context, undefined, {
        strictOrgPolicy: true,
      })
    ).mode;
  },
  readBotPlugins: readBotTurnPluginSelections,
  readCustomBotRevision: async (botId) => {
    const { assertCustomBotHomeAvailable } =
      await import('../bots/bot-services-runtime');
    return (await assertCustomBotHomeAvailable(botId)).revision;
  },
};

/** Read once at the start of a dispatch, before anything shapes its session. */
export function readOrchestratorSessionFlags(
  dependencies: OrchestratorTypedSteerDependencies = HOST_DEPENDENCIES,
): OrchestratorSessionFlags {
  return dependencies.readFlags();
}

/**
 * A custom Bot's registry revision, which every write to its record moves
 * (pins, name, Primary handoff, archive); null for the Orchestrator, unknown
 * when the Bot is not active or can't be read. Read before the dispatch's
 * chat scope check (CAN-10288).
 */
export async function readBotRecordRevision(
  botId: BotId,
  dependencies: OrchestratorTypedSteerDependencies = HOST_DEPENDENCIES,
): Promise<number | 'unknown' | null> {
  if (botId === APP_ADVISOR_BOT_ID) return null;
  try {
    return await dependencies.readCustomBotRevision(botId);
  } catch {
    return 'unknown';
  }
}

/**
 * The inputs outside a request that shape an Orchestrator session's tools
 * (tool profile) or system prompt. A follow-up that would see other values
 * may not run as this session was started.
 */
function sessionShape(
  flags: OrchestratorSessionFlags,
  preferences: SessionShapePreferences,
  messagingGuidance: string | null,
): string {
  return JSON.stringify([
    flags.botModesEnabled,
    flags.botsExperimentEnabled,
    preferences.codexMultiAgentAppAdvisorEnabled,
    preferences.codexMaxConcurrentSubagents ?? null,
    messagingGuidance,
  ]);
}

const NEVER_ADMITS = (): Promise<boolean> => Promise.resolve(false);

/**
 * What a Bot turn's typed follow-up must still pass (CAN-8542, CAN-10288):
 * the session it would run in has the shape this dispatch gave it; the
 * Bot's mode now is the one the turn's identity block states; plugins left
 * to the Bot are still the ones the dispatch read; a custom Bot is still
 * active with an unchanged record; and the dispatch's Bot-mode check admits
 * it now (a Codex turn needs Autopilot). A switch that changed while the
 * dispatch ran, or anything the dispatch could not read, leaves the turn
 * unknown, so nothing joins it.
 */
export function orchestratorTypedSteerAdmission(
  dispatch: {
    /** {@link readOrchestratorSessionFlags} from the start of the dispatch. */
    readonly flagsAtStart: OrchestratorSessionFlags;
    readonly preferences: SessionShapePreferences;
    readonly messagingGuidance: string | null;
    readonly executionHarness: string;
    readonly botId: BotId;
    /** `BotTurnIdentity.shownMode`; null with no identity block. */
    readonly shownMode: BotMode | 'unknown' | null;
    /** What the dispatch read from the Bot for a request naming no plugins. */
    readonly botPluginsRead: ChatTabPluginSelections | undefined;
    /** {@link readBotRecordRevision}, awaited before the scope check. */
    readonly recordRevision: number | 'unknown' | null;
  },
  dependencies: OrchestratorTypedSteerDependencies = HOST_DEPENDENCIES,
): (followUp: ChatSendMessageRequest) => Promise<boolean> {
  const flagsNow = dependencies.readFlags();
  if (
    flagsNow.botModesEnabled !== dispatch.flagsAtStart.botModesEnabled ||
    flagsNow.botsExperimentEnabled !==
      dispatch.flagsAtStart.botsExperimentEnabled ||
    dispatch.shownMode === 'unknown' ||
    dispatch.recordRevision === 'unknown'
  )
    return NEVER_ADMITS;
  const { botId, recordRevision, shownMode } = dispatch;
  const pluginsRead =
    dispatch.botPluginsRead === undefined
      ? undefined
      : stableStringify(dispatch.botPluginsRead);
  const dispatched = sessionShape(
    dispatch.flagsAtStart,
    dispatch.preferences,
    dispatch.messagingGuidance,
  );
  return async (followUp) => {
    const [preferences, messagingGuidance] = await Promise.all([
      dependencies.readPreferences(),
      dependencies.readMessagingGuidance(followUp),
    ]);
    const flags = dependencies.readFlags();
    if (sessionShape(flags, preferences, messagingGuidance) !== dispatched)
      return false;
    if (
      recordRevision !== null &&
      (await dependencies.readCustomBotRevision(botId)) !== recordRevision
    )
      return false;
    // The identity block states a mode only with both switches on.
    const modeNow =
      flags.botModesEnabled && flags.botsExperimentEnabled
        ? await dependencies.readEffectiveMode(botId)
        : null;
    if (modeNow !== shownMode) return false;
    if (
      followUp.pluginSelections === undefined &&
      (pluginsRead === undefined ||
        stableStringify(
          await dependencies.readBotPlugins(botId, preferences),
        ) !== pluginsRead)
    )
      return false;
    const refusal = await dependencies.botModeRefusal(
      followUp,
      dispatch.executionHarness,
    );
    return refusal === null;
  };
}
