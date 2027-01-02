import {
  VoiceAgentUnavailableError,
  type VoiceModelRequest,
} from '@canopy/core-runtime/voice';
import { HelperPolicyBlockedError } from '@canopy/core-runtime/node/agent/helpers';
import {
  AgentHostRouteUnavailableError,
  AgentHostVoiceRefusedError,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { DaemonBuildProfile } from './egress-policy';
import type {
  CoreProviderAuthStatus,
  VoiceChatTarget,
  WorkerAgentVoiceChatBilling,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  APP_ADVISOR_BOT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  ORCHESTRATOR_LABEL,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import type { DaemonHelperHost } from './agent-helper-runs';
import type { DaemonBotsCoreBundle } from './bots';
import type { DaemonVoiceServices } from './voice-chat-host';
import {
  resolveShareRunWorkOwnerFromDataRoot,
  type PersonalOrgLinkResolver,
} from './telemetry-sync/data-root-readers';

function unavailable(): VoiceAgentUnavailableError {
  return new VoiceAgentUnavailableError(
    "Your voice agent model can't answer right now. Check Settings, Voice.",
  );
}

function savedContext(executionContext: string): WorkspaceContext {
  const context = parseWorkspaceContext(executionContext);
  if (!context) throw unavailable();
  return context;
}

export function daemonVoiceServices(options: {
  dataRoot: string;
  productName: string;
  helpers: () =>
    | (Pick<DaemonHelperHost, 'checkVoicePairing'> & {
        service: Pick<DaemonHelperHost['service'], 'run'>;
      })
    | undefined;
  profile: DaemonBuildProfile;
  codexStatus: () =>
    | Pick<CoreProviderAuthStatus, 'authenticated' | 'probeFailed'>
    | undefined;
  workspaceContext: () => Promise<WorkspaceContext | null>;
  resolvePersonalOrgLink?: PersonalOrgLinkResolver;
  preferences: () => Promise<PreferencesData | undefined>;
  bots?: Pick<DaemonBotsCoreBundle, 'core' | 'gate'>;
}): DaemonVoiceServices {
  const models = createDaemonPreferenceModelFacts({
    platform: process.platform,
  });
  const workOwner = async (
    target: VoiceChatTarget,
    executionContext: string | undefined,
  ): Promise<WorkOwner | null> => {
    if (executionContext !== undefined) {
      return savedContext(executionContext);
    }
    const context = await options.workspaceContext().catch(() => null);
    const owner = await resolveShareRunWorkOwnerFromDataRoot(
      options.dataRoot,
      target,
      context === null
        ? {
            selectedOrganizationId: 'unknown',
            resolvePersonalOrgLink: (): ReturnType<PersonalOrgLinkResolver> =>
              Promise.resolve('unknown'),
          }
        : {
            selectedOrganizationId:
              context.kind === 'organization' ? context.organizationId : null,
            resolvePersonalOrgLink: options.resolvePersonalOrgLink,
          },
    );
    if (owner.kind === 'unknown') return null;
    return owner.kind === 'none' ? { kind: 'personal' } : owner;
  };
  const preferences = async (): Promise<PreferencesData> => {
    const value = await options.preferences();
    if (!value) throw unavailable();
    return value;
  };
  return {
    productName: options.productName,
    checkPairing: async (bridge) =>
      options.helpers()?.checkVoicePairing(bridge),
    handoffAsksFirst: async () =>
      (await preferences()).voiceHandoffAsksFirst === true,
    async botName(botId) {
      const { bots } = options;
      if (!bots) return undefined;
      try {
        if (!(await bots.gate.refresh())) return undefined;
        await bots.core.store.loadForRead();
        const stored = bots.core.store
          .snapshot()
          .find((record) => record.botId === botId)?.name;
        const name =
          botId === APP_ADVISOR_BOT_ID
            ? orchestratorDisplayName(stored)
            : (stored ?? '');
        const spoken = name.replace(/[\s<>]+/gu, ' ').trim();
        return spoken === '' ||
          (botId === APP_ADVISOR_BOT_ID && spoken === ORCHESTRATOR_LABEL)
          ? undefined
          : spoken;
      } catch (error) {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: "Voice couldn't read a Bot's name", error: error instanceof Error ? error.message : '' })}\n`,
        );
        return undefined;
      }
    },
    async runModel<T>(
      request: VoiceModelRequest<T>,
      executionContext: string | undefined,
      chatBilling?: () => WorkerAgentVoiceChatBilling,
    ): Promise<T> {
      const helpers = options.helpers();
      const prefs = await preferences();
      const model = prefs.voiceAgentModel ?? prefs.summaryModel;
      const harness = models.executionHarness(model);
      if (
        !helpers ||
        !models.modelSource(model) ||
        (harness !== 'claude' && harness !== 'codex')
      )
        throw unavailable();
      if (harness === 'codex' && options.profile !== 'default') {
        const status = options.codexStatus();
        if (!status?.authenticated || status.probeFailed)
          throw new VoiceAgentUnavailableError(
            "The model voice would use runs on Codex, which isn't connected.",
          );
      }
      const chosenLevel =
        model === prefs.summaryModel ? prefs.summaryThinkingLevel : 'low';
      const thinkingLevel = models.clampThinkingLevel(chosenLevel, model);
      const onDeviceOnly = models.modelSource(model) === 'ollama';
      const billing = onDeviceOnly ? undefined : chatBilling?.();
      const modelConfig = {
        ...prefs.providerModelConfigDefaults?.[harness],
        thinkingLevel,
      };
      const workspaceId = request.target.projectId;
      try {
        const result = await helpers.service.run({
          kind: 'chat_summary',
          runnerKind: 'voice',
          label: request.label,
          model,
          thinkingLevel,
          modelConfig,
          workOwner: await workOwner(request.target, executionContext),
          ...(!isBotProjectId(workspaceId) && { workspaceId }),
          cwd: options.dataRoot,
          systemPrompt: request.systemPrompt,
          userMessage: request.userMessage,
          schema: request.schema,
          isResult: request.isResult,
          maxTurns: 1,
          timeoutMs: 60_000,
          isolated: true,
          ephemeralSession: true,
          localMemoryEnabled: prefs.localMemoryEnabled === true,
          routing: { onDeviceOnly },
          ...(!onDeviceOnly && {
            voice: {
              ...billing,
              chat: {
                ...request.target,
                ...(executionContext !== undefined && {
                  executionContext: serializeWorkspaceContext(
                    savedContext(executionContext),
                  ),
                }),
              },
              thinkingLevel: chosenLevel,
            },
          }),
          policyRefusalMessage:
            "Your organization's model policy doesn't allow the model voice uses.",
          ...(request.signal && { signal: request.signal }),
        });
        if (result.value === null) throw unavailable();
        return result.value;
      } catch (error) {
        if (
          request.signal?.aborted ||
          error instanceof VoiceAgentUnavailableError
        )
          throw error;
        if (
          error instanceof HelperPolicyBlockedError ||
          error instanceof AgentHostVoiceRefusedError
        )
          throw new VoiceAgentUnavailableError(error.message);
        if (error instanceof AgentHostRouteUnavailableError) {
          const route =
            error.reason === 'aiCreditsRouted'
              ? 'AI Credits'
              : error.reason === 'modelGatewayRouted'
                ? 'your AI gateway'
                : 'the account proxy';
          throw new VoiceAgentUnavailableError(
            `Voice can't use ${route} yet. Choose a connected model in Settings, Voice.`,
          );
        }
        throw unavailable();
      }
    },
  };
}
