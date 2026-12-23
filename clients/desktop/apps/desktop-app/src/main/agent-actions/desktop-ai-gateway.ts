import type { SendableBrowserWindow } from '../lib/window-send';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  AiGatewayAction,
  AgentActionCall,
  AgentJson,
} from '@canopy/agent-actions';
import {
  aiGatewayListSchema,
  gatewayModelsSchema,
  personalAiGatewayConfigSchema,
  type AiGatewayEntry,
  type AiGatewayList,
  personalAiGatewayKindSchema,
  personalAiGatewayUseInCloudChatsSchema,
  type AiGatewayScope,
  type PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
import {
  aiGatewayConnectionResultSchema,
  suggestGatewayModel,
  type AiGatewayConnectionResult,
  type DiscoveredGatewayModel,
} from '@canopy/protocol/model-gateway/discovery';
import {
  parseAiGatewayKind,
  resolveAiGatewayPreset,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import {
  AI_GATEWAY_LIST_CAPABILITY,
  MODEL_GATEWAY_MAX_GATEWAYS,
  MODEL_GATEWAY_MAX_MODELS,
} from '@canopy/protocol/canopy-server';
import { organizationConfigDetailSchema } from '@canopy/protocol/settings/organization';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { acquireSettingsBridgeSession } from '../canopy-cloud/settings-session';
import { executeSettingsOperation } from '../canopy-cloud/settings-client';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  authorizeDesktopGatewayScope,
  connectDesktopGateway,
  connectDeviceGateway,
} from '../services/ai-gateway-settings';
import { requestApprovalDecision } from '../approvals/prompt-bridge';
import { requestSecretInputApproval } from '../approvals/secret-input';
import { cancelApproval } from '../approvals/pending-approvals';
import { accountUsesDeviceModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import type { CanopyCloudAccountEntry } from '../lib/canopy-cloud-account-store';
import {
  getLocalModelGatewayOrganizationId,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  readLocalModelGateway,
  readLocalModelGatewayKind,
  updateLocalModelGateway,
} from '../lib/local-model-gateway-store';
import { MODEL_GATEWAY_OWNED_CUSTODY } from '../lib/model-gateway-owned-custody';
import {
  readModelGatewayDeviceSnapshot,
  updateModelGatewayDevice,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  isModelGatewayUsedOnThisComputer,
  setModelGatewayUsedOnThisComputer,
} from '../lib/model-gateway-device-use';

interface DiscoveryReceipt {
  accountId: string;
  organizationId: string;
  baseUrl: string;
  kind?: AiGatewayKind;
  sessionKey: string;
  expiresAt: number;
  models: DiscoveredGatewayModel[];
  /**
   * The gateway the discovery is bound to (CAN-10012): one of the owner's,
   * `new` for a gateway to add, or absent for the default.
   */
  gateway?: string;
  /**
   * A new gateway's key, held in main's memory only until update adds the
   * gateway and keeps it in that gateway's slot, or the receipt expires.
   */
  pendingApiKey?: string;
}
const discoveries = new Map<string, DiscoveryReceipt>();
function json(value: unknown): AgentJson {
  return z.json().parse(JSON.parse(JSON.stringify(value)));
}

type GatewayIntent = 'read' | 'connect' | 'update';
type GatewayPatch = Extract<
  AiGatewayAction,
  { type: 'settings.ai_gateway.update' }
>['patch'];

interface GatewayRead {
  gateway: PersonalAiGatewayConfig | null;
  /** The preset a custom gateway URL belongs to. */
  gatewayKind: AiGatewayKind | null;
  /** Hosted Personal only: where the gateway is used. */
  useOn?: { useInCloudChats: boolean; useOnThisComputer: boolean };
  /** The device choice could not be read; `useOn` shows it as off. */
  deviceChoiceUnknown?: true;
}

/**
 * Where one action's gateway lives. The approval flow is the same for both;
 * only storage differs: the account's hosted gateway, or the device gateway
 * while the account names no Personal organization.
 */
interface GatewayBackend {
  readonly accountId: string;
  readonly organizationId: string;
  readonly scope: AiGatewayScope;
  authorize(intent: GatewayIntent): Promise<void>;
  /** Abort when the account, Personal organization or device scope changes. */
  onScopeChange(abort: () => void): () => void;
  readConfig(signal: AbortSignal): Promise<GatewayRead>;
  connect(
    input: {
      baseUrl: string;
      kind?: AiGatewayKind;
      apiKey?: string;
      gatewayId?: string;
      saveKey?: boolean;
    },
    signal: AbortSignal,
  ): Promise<AiGatewayConnectionResult>;
  /** The owner's gateways, or null where the server keeps only one. */
  readList(signal: AbortSignal): Promise<AiGatewayList | null>;
  /**
   * A list write through the settings service, whose follow-up for a
   * `remove` deletes that gateway's key on this computer (best effort).
   */
  writeList(change: GatewayListWrite): Promise<AiGatewayList>;
  write(input: {
    expectedRevision: string;
    patch: Omit<GatewayPatch, 'addDiscovered' | 'useOnThisComputer'>;
    models: PersonalAiGatewayConfig['models'];
    replaceModels: boolean;
  }): Promise<void>;
}

/** One write to an owner's gateway list (CAN-10011 operations). */
type GatewayListWrite =
  | {
      kind: 'create';
      expectedListRevision: string;
      fields: GatewayListFields & {
        baseUrl: string;
        models: PersonalAiGatewayConfig['models'];
      };
    }
  | {
      kind: 'update';
      gatewayId: string;
      expectedRevision: string;
      fields: GatewayListFields;
    }
  | { kind: 'remove'; gatewayId: string; expectedRevision: string }
  | { kind: 'make-default'; gatewayId: string; expectedListRevision: string };

interface GatewayListFields {
  displayName?: string | null;
  baseUrl?: string;
  kind?: AiGatewayKind | null;
  models?: PersonalAiGatewayConfig['models'];
  enabled?: boolean;
}

/** The name an approval shows for one gateway: its name, else its host. */
function gatewayTitle(gateway: AiGatewayEntry): string {
  const host = new URL(gateway.baseUrl).hostname;
  return gateway.displayName && gateway.displayName !== host
    ? `${gateway.displayName} (${host})`
    : host;
}

/** A Personal update names the gateway kind `kind`. */
function personalGatewayPatch(
  patch: Omit<GatewayPatch, 'addDiscovered' | 'useOnThisComputer'>,
): Omit<GatewayPatch, 'addDiscovered' | 'useOnThisComputer' | 'gatewayKind'> & {
  kind?: AiGatewayKind | null;
} {
  const { gatewayKind, ...fields } = patch;
  return {
    ...fields,
    ...(gatewayKind === undefined ? {} : { kind: gatewayKind }),
  };
}

async function hostedGatewayBackend(
  action: AiGatewayAction,
  account: CanopyCloudAccountEntry,
): Promise<GatewayBackend> {
  const accountId = account.account?.id;
  if (!accountId) throw new Error('Signed-in account required');
  const organizationId =
    action.scope.kind === 'organization'
      ? action.scope.organizationId
      : 'expectedOrganizationId' in action.scope
        ? action.scope.expectedOrganizationId
        : account.personalOrganizationId;
  if (!organizationId) throw new Error('Personal organization unavailable');
  const scope: AiGatewayScope =
    action.scope.kind === 'personal'
      ? { kind: 'personal', expectedOrganizationId: organizationId }
      : { kind: 'organization', organizationId };
  const session = await acquireSettingsBridgeSession(accountId);
  await session.ensureReady({ userInitiated: true });
  return {
    accountId,
    organizationId,
    scope,
    authorize: async (intent) => {
      await authorizeDesktopGatewayScope(session, scope, intent);
    },
    onScopeChange: (abort) =>
      subscribeCanopyCloudAccountChanges((next) => {
        if (
          next?.account?.id !== accountId ||
          (scope.kind === 'personal' &&
            next.personalOrganizationId !== organizationId)
        )
          abort();
      }),
    readConfig: async (signal) => {
      if (scope.kind === 'personal') {
        const value = await executeSettingsOperation(
          session,
          'account.settings.ai-gateway.read',
          {},
          { signal },
        );
        const read = z
          .object({
            gateway: personalAiGatewayConfigSchema.nullable(),
            useInCloudChats: personalAiGatewayUseInCloudChatsSchema,
            gatewayKind: personalAiGatewayKindSchema,
          })
          .parse(value);
        // Unknown while the background service is down: off, as routing
        // treats it. Saving a change still needs the service.
        const usedHere = await isModelGatewayUsedOnThisComputer(
          organizationId,
        ).catch(() => null);
        return {
          gateway: read.gateway,
          gatewayKind: read.gatewayKind,
          useOn: {
            useInCloudChats: read.useInCloudChats,
            useOnThisComputer: usedHere ?? false,
          },
          ...(usedHere === null ? { deviceChoiceUnknown: true as const } : {}),
        };
      }
      const value = organizationConfigDetailSchema.parse(
        await executeSettingsOperation(
          session,
          'organization.settings.config',
          { organizationId },
          { signal },
        ),
      );
      return {
        gateway: {
          organizationId,
          displayName: value.modelGatewayDisplayName ?? null,
          baseUrl: value.modelGatewayBaseUrl,
          models: value.modelGatewayModels,
          enabled: value.enforceMemberModelGateway,
          onlyThisGateway: value.modelGatewayEnforced,
          promptCachePassthrough: value.modelGatewayPromptCachePassthrough,
          revision: value.modelGatewayRevision ?? 'absent',
        },
        gatewayKind: parseAiGatewayKind(value.modelGatewayKind),
      };
    },
    connect: (input, signal) =>
      scope.kind === 'personal'
        ? connectDesktopGateway(
            session,
            'account.settings.ai-gateway.connect',
            { expectedOrganizationId: organizationId, ...input },
            signal,
          )
        : connectDesktopGateway(
            session,
            'organization.settings.ai-gateway.connect',
            { organizationId, ...input },
            signal,
          ),
    readList: async (signal) => {
      if (!account.capabilities.includes(AI_GATEWAY_LIST_CAPABILITY))
        return null;
      const list = aiGatewayListSchema.parse(
        scope.kind === 'personal'
          ? await executeSettingsOperation(
              session,
              'account.settings.ai-gateways.list',
              {},
              { signal },
            )
          : await executeSettingsOperation(
              session,
              'organization.settings.ai-gateways.list',
              { organizationId },
              { signal },
            ),
      );
      if (list.organizationId !== organizationId)
        throw new Error('Stale gateway scope');
      return list;
    },
    writeList: async (change) => {
      const service = (
        await import('../services/account-organization-settings-host')
      ).getAccountOrganizationSettingsService();
      const owner =
        scope.kind === 'personal'
          ? { expectedOrganizationId: organizationId }
          : { organizationId };
      const prefix =
        scope.kind === 'personal'
          ? 'account.settings.ai-gateways'
          : 'organization.settings.ai-gateways';
      const request =
        change.kind === 'create'
          ? {
              operation: `${prefix}.create`,
              input: {
                ...owner,
                expectedListRevision: change.expectedListRevision,
                ...change.fields,
              },
            }
          : change.kind === 'update'
            ? {
                operation: `${prefix}.update`,
                input: {
                  ...owner,
                  gatewayId: change.gatewayId,
                  expectedRevision: change.expectedRevision,
                  ...change.fields,
                },
              }
            : change.kind === 'remove'
              ? {
                  operation: `${prefix}.remove`,
                  input: {
                    ...owner,
                    gatewayId: change.gatewayId,
                    expectedRevision: change.expectedRevision,
                  },
                }
              : {
                  operation: `${prefix}.make-default`,
                  input: {
                    ...owner,
                    gatewayId: change.gatewayId,
                    expectedListRevision: change.expectedListRevision,
                  },
                };
      const result = await service.write({ accountId, ...request });
      if (!result.ok) throw new Error('Gateway update failed');
      return aiGatewayListSchema.parse(result.result);
    },
    write: async ({ expectedRevision, patch, models, replaceModels }) => {
      const service = (
        await import('../services/account-organization-settings-host')
      ).getAccountOrganizationSettingsService();
      const result =
        scope.kind === 'personal'
          ? await service.write({
              accountId,
              operation: 'account.settings.ai-gateway.update',
              input: {
                expectedOrganizationId: organizationId,
                expectedRevision,
                ...personalGatewayPatch(patch),
                ...(replaceModels ? { models } : {}),
              },
            })
          : await service.write({
              accountId,
              operation: 'organization.settings.policies.update',
              input: {
                organizationId,
                expectedModelGatewayRevision: expectedRevision,
                ...(patch.displayName === undefined
                  ? {}
                  : { modelGatewayDisplayName: patch.displayName }),
                ...(patch.baseUrl === undefined
                  ? {}
                  : { modelGatewayBaseUrl: patch.baseUrl }),
                ...(patch.gatewayKind === undefined
                  ? {}
                  : { modelGatewayKind: patch.gatewayKind }),
                ...(patch.models === undefined && !replaceModels
                  ? {}
                  : { modelGatewayModels: models }),
                ...(patch.enabled === undefined
                  ? {}
                  : { enforceMemberModelGateway: patch.enabled }),
                ...(patch.onlyThisGateway === undefined
                  ? {}
                  : { modelGatewayEnforced: patch.onlyThisGateway }),
                ...(patch.promptCachePassthrough === undefined
                  ? {}
                  : {
                      modelGatewayPromptCachePassthrough:
                        patch.promptCachePassthrough,
                    }),
              },
            });
      if (!result.ok) throw new Error('Gateway update failed');
    },
  };
}

/** The device gateway: Personal scope only, with nothing sent off the device. */
async function deviceGatewayBackend(
  action: AiGatewayAction,
): Promise<GatewayBackend> {
  if (action.scope.kind !== 'personal')
    throw new Error('Signed-in account required');
  const organizationId = MODEL_GATEWAY_OWNED_CUSTODY
    ? (await readModelGatewayDeviceSnapshot()).organizationId
    : await getLocalModelGatewayOrganizationId();
  if (
    'expectedOrganizationId' in action.scope &&
    action.scope.expectedOrganizationId !== organizationId
  )
    throw new Error('Stale gateway scope');
  const requireDeviceScope = async (): Promise<void> => {
    const read = await readCanopyCloudAccountWithStatus();
    if (read.status !== 'ok' || !accountUsesDeviceModelGateway(read.entry))
      throw new Error('Stale gateway scope');
  };
  return {
    accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
    organizationId,
    scope: { kind: 'personal', expectedOrganizationId: organizationId },
    authorize: requireDeviceScope,
    onScopeChange: (abort) =>
      subscribeCanopyCloudAccountChanges((next) => {
        if (!accountUsesDeviceModelGateway(next)) abort();
      }),
    readConfig: async () => {
      if (!MODEL_GATEWAY_OWNED_CUSTODY)
        return {
          gateway: await readLocalModelGateway(),
          gatewayKind: await readLocalModelGatewayKind(),
        };
      // One read: the config and its kind agree.
      const device = await readModelGatewayDeviceSnapshot();
      return { gateway: device.gateway, gatewayKind: device.gatewayKind };
    },
    // The device gateway stays single (CAN-10010): no gateway id, and a
    // connect always keeps the key.
    connect: ({ baseUrl, kind, apiKey }, signal) =>
      connectDeviceGateway(
        {
          expectedOrganizationId: organizationId,
          baseUrl,
          ...(kind ? { kind } : {}),
          ...(apiKey ? { apiKey } : {}),
        },
        signal,
      ),
    readList: () => Promise.resolve(null),
    writeList: () =>
      Promise.reject(new Error("This computer's AI gateway is a single one.")),
    write: async ({ expectedRevision, patch, models, replaceModels }) => {
      await requireDeviceScope();
      await (
        MODEL_GATEWAY_OWNED_CUSTODY
          ? updateModelGatewayDevice
          : updateLocalModelGateway
      )({
        expectedOrganizationId: organizationId,
        expectedRevision,
        ...personalGatewayPatch(patch),
        ...(replaceModels ? { models } : {}),
      });
    },
  };
}

const SINGLE_GATEWAY_SERVER =
  'This account keeps one AI gateway per owner. Omit gatewayId and newGateway.';

/**
 * `models` plus the receipt's discovered models it doesn't have, with IDs
 * unique across the owner's gateways (`reservedIds`). Discovery lists whole
 * catalogs, but a gateway saves at most MODEL_GATEWAY_MAX_MODELS: a preset
 * falls back to its suggestions.
 */
function addDiscoveredModels(
  current: PersonalAiGatewayConfig['models'],
  receipt: DiscoveryReceipt,
  organizationId: string,
  reservedIds: readonly string[],
): PersonalAiGatewayConfig['models'] {
  const models = [...current];
  let adding = receipt.models.filter(
    (discovered) => !models.some((model) => model.gatewayId === discovered.id),
  );
  if (models.length + adding.length > MODEL_GATEWAY_MAX_MODELS) {
    const room = Math.max(0, MODEL_GATEWAY_MAX_MODELS - models.length);
    const pending = adding;
    adding = (
      resolveAiGatewayPreset(receipt.baseUrl, receipt.kind)
        ?.suggestedModelIds ?? []
    )
      .flatMap((id) => pending.filter((discovered) => discovered.id === id))
      .slice(0, room);
    if (adding.length === 0)
      throw new Error(
        `Too many models to add: the gateway lists ${receipt.models.length} and a gateway can have up to ${MODEL_GATEWAY_MAX_MODELS}. Pass explicit models.`,
      );
  }
  for (const discovered of adding)
    models.push(
      suggestGatewayModel(discovered, models, organizationId, {
        baseUrl: receipt.baseUrl,
        kind: receipt.kind,
        reservedIds,
      }),
    );
  return models;
}

export async function executeDesktopAiGateway(
  action: AiGatewayAction,
  call: AgentActionCall<CanopyInjectedToolRuntime>,
): Promise<AgentJson> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') throw new Error('Signed-in account required');
  // Only the Personal scope can be the device gateway. An organization's
  // gateway stays hosted, including before the Personal id arrives.
  const useDevice =
    action.scope.kind === 'personal' &&
    accountUsesDeviceModelGateway(read.entry);
  let backend: GatewayBackend;
  if (useDevice) backend = await deviceGatewayBackend(action);
  else if (read.entry) backend = await hostedGatewayBackend(action, read.entry);
  else throw new Error('Signed-in account required');
  const { accountId, organizationId, scope } = backend;
  const intent: GatewayIntent = action.type.endsWith('.get')
    ? 'read'
    : action.type.endsWith('.update')
      ? 'update'
      : 'connect';
  await backend.authorize(intent);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  call.signal?.addEventListener('abort', abort, { once: true });
  if (call.signal?.aborted) abort();
  const expires = setTimeout(abort, 120_000);
  const stopAccountWatch = backend.onScopeChange(abort);
  const signal = controller.signal;
  const identity = call.scope;
  const sessionKey = identity
    ? `${identity.workspaceId}/${identity.worktreeId}/${identity.chatId}`
    : '';
  const getWindow = (): SendableBrowserWindow | null =>
    call.host.worktreeActionRuntime?.getWindow() ??
    call.host.settingsWindow?.() ??
    null;
  const readConfig = (): Promise<GatewayRead> => backend.readConfig(signal);
  try {
    signal.throwIfAborted();
    if (action.type === 'settings.ai_gateway.get') {
      const [{ gateway, gatewayKind, useOn }, list] = await Promise.all([
        readConfig(),
        backend.readList(signal),
      ]);
      await backend.authorize('read');
      signal.throwIfAborted();
      return json({
        scope,
        gateway,
        ...(gateway && gatewayKind ? { gatewayKind } : {}),
        ...useOn,
        // Every gateway of the owner, the default first (CAN-10012).
        ...(list
          ? {
              gateways: list.gateways,
              listRevision: list.revision,
              canAddGateway: list.canAddGateway,
            }
          : {}),
      });
    }
    if (!identity || !getWindow()) return { status: 'key_required' };
    const event = {
      projectId: identity.workspaceId,
      worktreeId: identity.worktreeId,
      chatId: identity.chatId,
      provider: 'claude' as const,
      ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}),
    };
    if (action.type === 'settings.ai_gateway.connect') {
      const host = new URL(action.baseUrl).hostname;
      const newGateway = action.newGateway === true;
      let target: AiGatewayEntry | undefined;
      if (action.gatewayId !== undefined || newGateway) {
        const list = await backend.readList(signal);
        if (!list) throw new Error(SINGLE_GATEWAY_SERVER);
        if (action.gatewayId !== undefined) {
          target = list.gateways.find(
            (gateway) => gateway.gatewayId === action.gatewayId,
          );
          if (!target) throw new Error('AI gateway not found.');
        } else if (
          list.gateways.length >= MODEL_GATEWAY_MAX_GATEWAYS ||
          (list.gateways.length > 0 && !list.canAddGateway)
        )
          throw new Error("Adding another AI gateway isn't available.");
      }
      // A new gateway's key has no slot until update adds the gateway, so a
      // keyless connect is refused before anything is probed.
      let connectedKey: string | undefined;
      const result = await requestSecretInputApproval({
        sessionKey,
        signal,
        getWindow,
        event: {
          ...event,
          title: target
            ? `Connect AI gateway ${gatewayTitle(target)}?`
            : newGateway
              ? `Connect a new AI gateway at ${host}?`
              : `Connect AI gateway ${host}?`,
          details: { kind: 'tool', toolName: 'settings.ai_gateway.connect' },
        },
        consume: async (secret): Promise<AiGatewayConnectionResult> => {
          signal.throwIfAborted();
          if (newGateway && !secret) return { status: 'key_required' };
          await backend.authorize(intent);
          connectedKey = secret || undefined;
          return aiGatewayConnectionResultSchema.parse(
            await backend.connect(
              {
                baseUrl: action.baseUrl,
                ...(action.gatewayKind ? { kind: action.gatewayKind } : {}),
                ...(secret ? { apiKey: secret } : {}),
                ...(target ? { gatewayId: target.gatewayId } : {}),
                ...(newGateway ? { saveKey: false } : {}),
              },
              signal,
            ),
          );
        },
      });
      if (!result) return { status: 'key_required' };
      if (result.status !== 'connected') return json(result);
      signal.throwIfAborted();
      const discoveryId = randomUUID();
      for (const [id, receipt] of discoveries)
        if (receipt.expiresAt < Date.now() || receipt.accountId !== accountId)
          discoveries.delete(id);
      if (discoveries.size >= 64) discoveries.clear();
      if (newGateway && !connectedKey) return { status: 'key_required' };
      discoveries.set(discoveryId, {
        accountId,
        organizationId,
        sessionKey,
        baseUrl: result.baseUrl,
        ...(action.gatewayKind ? { kind: action.gatewayKind } : {}),
        models: result.models,
        expiresAt: Date.now() + 5 * 60_000,
        ...(target ? { gateway: target.gatewayId } : {}),
        ...(newGateway ? { gateway: 'new', pendingApiKey: connectedKey } : {}),
      });
      return json({
        ...result,
        discoveryId,
        ...(target ? { gatewayId: target.gatewayId } : {}),
      });
    }
    let approvalId: string | undefined;
    const cancel = (): void => {
      if (approvalId) cancelApproval(approvalId, 'gateway_update_cancelled');
    };
    /** Ask the person to approve exactly this change. */
    const approve = async (title: string): Promise<boolean> => {
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await requestApprovalDecision({
          sessionKey,
          getWindow,
          timeoutMs: 120_000,
          event: {
            ...event,
            title,
            details: {
              kind: 'tool',
              toolName: 'settings.ai_gateway.update',
              inputSummary: title,
            },
          },
          // No tool policy applies to this prompt: a policy change shows it
          // again at the new revision and never decides it (CAN-4129).
          revalidate: () => Promise.resolve('prompt'),
          onRegistered: (id) => {
            approvalId = id;
            if (signal.aborted) cancel();
          },
        });
        return (
          result.kind === 'decision' && result.decision.behavior === 'allow'
        );
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
    /** A discovery bound to this account, scope, session, gateway and URL. */
    const discoveryFor = (
      gateway: string | undefined,
      baseUrl: string | null,
    ): DiscoveryReceipt => {
      const receipt = action.discoveryId
        ? discoveries.get(action.discoveryId)
        : undefined;
      if (
        !receipt ||
        receipt.accountId !== accountId ||
        receipt.organizationId !== organizationId ||
        receipt.sessionKey !== sessionKey ||
        receipt.gateway !== gateway ||
        receipt.baseUrl !== baseUrl ||
        receipt.expiresAt < Date.now()
      )
        throw new Error('Stale gateway discovery');
      return receipt;
    };
    if (action.gatewayId !== undefined || action.newGateway === true) {
      const list = await backend.readList(signal);
      if (!list) throw new Error(SINGLE_GATEWAY_SERVER);
      const { addDiscovered, makeDefault, ...fields } = action.patch;
      // Model ids stay unique across the owner's gateways.
      const reservedIds = (exceptGatewayId?: string): string[] =>
        list.gateways.flatMap((gateway) =>
          gateway.gatewayId === exceptGatewayId
            ? []
            : gateway.models.map((model) => model.id),
        );
      if (action.newGateway === true) {
        if (list.revision !== action.expectedRevision)
          throw new Error('Stale gateway revision');
        const pending = action.discoveryId
          ? discoveries.get(action.discoveryId)
          : undefined;
        const receipt = discoveryFor(
          'new',
          fields.baseUrl ?? pending?.baseUrl ?? null,
        );
        const kind =
          fields.gatewayKind === undefined ? receipt.kind : fields.gatewayKind;
        const models = gatewayModelsSchema.parse(
          addDiscovered
            ? addDiscoveredModels(
                fields.models ?? [],
                receipt,
                organizationId,
                reservedIds(),
              )
            : (fields.models ?? []),
        );
        if (models.length === 0) throw new Error('Select a model to add');
        const name = fields.displayName ?? null;
        const host = new URL(receipt.baseUrl).hostname;
        const title = `Add AI gateway ${name && name !== host ? `${name} (${host})` : host} with ${models.length} models${fields.enabled === false ? '; leave it off' : ''}?`;
        if (!(await approve(title))) {
          // A denied add drops the key it held, not only on expiry.
          receipt.pendingApiKey = undefined;
          if (action.discoveryId) discoveries.delete(action.discoveryId);
          return { status: 'denied' };
        }
        signal.throwIfAborted();
        await backend.authorize(intent);
        if (receipt.expiresAt < Date.now())
          throw new Error('Stale gateway discovery');
        const saved = await backend.writeList({
          kind: 'create',
          expectedListRevision: action.expectedRevision,
          fields: {
            baseUrl: receipt.baseUrl,
            models,
            ...(name === null ? {} : { displayName: name }),
            ...(kind ? { kind } : {}),
            ...(fields.enabled === undefined
              ? {}
              : { enabled: fields.enabled }),
          },
        });
        const created = saved.gateways.find(
          (gateway) =>
            !list.gateways.some(
              (previous) => previous.gatewayId === gateway.gatewayId,
            ),
        );
        const apiKey = receipt.pendingApiKey;
        receipt.pendingApiKey = undefined;
        if (action.discoveryId) discoveries.delete(action.discoveryId);
        // Keep the key in the new gateway's own slot on this computer.
        let keySaved = false;
        if (created && apiKey) {
          const connected = await backend
            .connect(
              {
                baseUrl: created.baseUrl,
                ...(created.kind ? { kind: created.kind } : {}),
                apiKey,
                // By id even for a first gateway: the cached account may
                // still name another default.
                gatewayId: created.gatewayId,
              },
              signal,
            )
            .catch(() => null);
          keySaved = connected?.status === 'connected';
        }
        return json({
          status: 'created',
          organizationId,
          ...(created ? { gatewayId: created.gatewayId } : {}),
          keySaved,
        });
      }
      const target = list.gateways.find(
        (gateway) => gateway.gatewayId === action.gatewayId,
      );
      if (!target) throw new Error('AI gateway not found.');
      if (makeDefault) {
        if (Object.keys(fields).length > 0 || addDiscovered)
          throw new Error('Make a gateway the default on its own.');
        if (list.revision !== action.expectedRevision)
          throw new Error('Stale gateway revision');
        if (target.isDefault)
          return json({
            status: 'updated',
            organizationId,
            gatewayId: target.gatewayId,
          });
        const title = `Make ${gatewayTitle(target)} your default AI gateway? Cloud chats switch to it.`;
        if (!(await approve(title))) return { status: 'denied' };
        signal.throwIfAborted();
        await backend.authorize(intent);
        await backend.writeList({
          kind: 'make-default',
          gatewayId: target.gatewayId,
          expectedListRevision: action.expectedRevision,
        });
        return json({
          status: 'updated',
          organizationId,
          gatewayId: target.gatewayId,
        });
      }
      if (target.revision !== action.expectedRevision)
        throw new Error('Stale gateway revision');
      if (fields.baseUrl === null) {
        if (Object.keys(fields).length > 1 || addDiscovered)
          throw new Error('Remove a gateway on its own.');
        const next = target.isDefault
          ? list.gateways.find(
              (gateway) =>
                gateway.gatewayId !== target.gatewayId && gateway.enabled,
            )
          : undefined;
        const title = `Remove AI gateway ${gatewayTitle(target)}?${next ? ` ${gatewayTitle(next)} becomes your default gateway.` : ''}`;
        if (!(await approve(title))) return { status: 'denied' };
        signal.throwIfAborted();
        await backend.authorize(intent);
        await backend.writeList({
          kind: 'remove',
          gatewayId: target.gatewayId,
          expectedRevision: action.expectedRevision,
        });
        return json({
          status: 'removed',
          organizationId,
          gatewayId: target.gatewayId,
        });
      }
      const baseUrl = fields.baseUrl ?? target.baseUrl;
      const receipt = addDiscovered
        ? discoveryFor(target.gatewayId, baseUrl)
        : undefined;
      const kind =
        fields.gatewayKind === undefined && receipt?.kind
          ? receipt.kind
          : fields.gatewayKind;
      const models = gatewayModelsSchema.parse(
        receipt
          ? addDiscoveredModels(
              fields.models ?? target.models,
              receipt,
              organizationId,
              reservedIds(target.gatewayId),
            )
          : (fields.models ?? target.models),
      );
      const enabled = fields.enabled ?? target.enabled;
      if (enabled && models.length === 0)
        throw new Error('Select a model before enabling');
      const changes = [
        ...(fields.enabled === undefined || fields.enabled === target.enabled
          ? []
          : [enabled ? 'turn it on' : 'turn it off']),
        // The kind picks the protocol and discovery the gateway is used with.
        ...(kind === undefined || kind === (target.kind ?? null)
          ? []
          : [
              kind === null
                ? 'clear its gateway type'
                : `save it as ${resolveAiGatewayPreset(null, kind)?.name ?? kind}`,
            ]),
      ];
      const title = `Save ${gatewayTitle({
        ...target,
        baseUrl,
        displayName:
          fields.displayName === undefined
            ? target.displayName
            : fields.displayName,
      })} with ${models.length} models${changes.length ? `; ${changes.join('; ')}` : ''}?`;
      if (!(await approve(title))) return { status: 'denied' };
      signal.throwIfAborted();
      await backend.authorize(intent);
      if (receipt && receipt.expiresAt < Date.now())
        throw new Error('Stale gateway discovery');
      await backend.writeList({
        kind: 'update',
        gatewayId: target.gatewayId,
        expectedRevision: action.expectedRevision,
        fields: {
          ...(fields.displayName === undefined
            ? {}
            : { displayName: fields.displayName }),
          ...(fields.baseUrl === undefined ? {} : { baseUrl }),
          ...(kind === undefined ? {} : { kind }),
          ...(fields.models === undefined && !receipt ? {} : { models }),
          ...(fields.enabled === undefined ? {} : { enabled }),
        },
      });
      if (action.discoveryId) discoveries.delete(action.discoveryId);
      return json({
        status: 'updated',
        organizationId,
        gatewayId: target.gatewayId,
      });
    }
    const { gateway: current, useOn, deviceChoiceUnknown } = await readConfig();
    if ((current?.revision ?? 'absent') !== action.expectedRevision)
      throw new Error('Stale gateway revision');
    const { addDiscovered, useOnThisComputer, ...requested } = action.patch;
    let patch = requested;
    if (
      !useOn &&
      (patch.useInCloudChats !== undefined || useOnThisComputer !== undefined)
    )
      throw new Error('Signed-in account required');
    const baseUrl =
      patch.baseUrl === undefined ? (current?.baseUrl ?? null) : patch.baseUrl;
    let models = patch.models ?? current?.models ?? [];
    let reusedReceipt: DiscoveryReceipt | undefined;
    if (addDiscovered) {
      // The default's discovery only: another gateway's names its gatewayId.
      const receipt = discoveryFor(undefined, baseUrl);
      reusedReceipt = receipt;
      // Models discovered the Bob way save as Bob unless the patch says.
      if (receipt.kind && patch.gatewayKind === undefined)
        patch = { ...patch, gatewayKind: receipt.kind };
      const list = await backend.readList(signal).catch(() => null);
      models = addDiscoveredModels(
        models,
        receipt,
        organizationId,
        (list?.gateways ?? []).flatMap((gateway) =>
          gateway.isDefault ? [] : gateway.models.map((model) => model.id),
        ),
      );
    }
    models = gatewayModelsSchema.parse(models);
    const enabled = patch.enabled ?? current?.enabled ?? false;
    const only = patch.onlyThisGateway ?? current?.onlyThisGateway ?? false;
    if (enabled && (!baseUrl || models.length === 0))
      throw new Error('Select a model before enabling');
    if (
      only &&
      (patch.useInCloudChats === false || useOnThisComputer === false)
    )
      throw new Error('Use only my AI gateway applies everywhere');
    // Clearing the URL of a configured gateway removes it, so say so rather
    // than "Save AI gateway with 0 models". Removal implies disabling, so
    // that change isn't listed; any other policy change still shows.
    const removing = baseUrl === null && Boolean(current?.baseUrl);
    const useOnChanges = [
      ...(patch.useInCloudChats === undefined ||
      patch.useInCloudChats === useOn?.useInCloudChats
        ? []
        : [
            patch.useInCloudChats
              ? 'use in cloud chats'
              : "don't use in cloud chats",
          ]),
      // An unknown current choice always lists the requested one.
      ...(useOnThisComputer === undefined ||
      (useOnThisComputer === useOn?.useOnThisComputer && !deviceChoiceUnknown)
        ? []
        : [
            useOnThisComputer
              ? 'use on this computer'
              : "don't use on this computer",
          ]),
    ];
    const policyChanges = [
      ...(patch.enabled === undefined || (removing && !enabled)
        ? []
        : [enabled ? 'enable AI gateway' : 'disable AI gateway']),
      ...(patch.onlyThisGateway === undefined
        ? enabled && only
          ? ['use only this gateway']
          : []
        : [
            only
              ? 'use only this gateway when enabled'
              : 'allow other providers',
          ]),
      ...useOnChanges,
    ];
    const title =
      removing && current?.baseUrl
        ? `Remove AI gateway ${new URL(current.baseUrl).hostname}${policyChanges.length ? `; ${policyChanges.join('; ')}` : ''}?`
        : `Save ${baseUrl ? new URL(baseUrl).hostname : 'AI gateway'} with ${models.length} models${policyChanges.length ? `; ${policyChanges.join('; ')}` : ''}?`;
    if (!(await approve(title))) return { status: 'denied' };
    signal.throwIfAborted();
    await backend.authorize(intent);
    signal.throwIfAborted();
    if (reusedReceipt && reusedReceipt.expiresAt < Date.now())
      throw new Error('Stale gateway discovery');
    // "This computer" is saved on this desktop only, before the hosted write:
    // if the background service refuses it, nothing hosted has moved, so the
    // same action can be retried as is. It is idempotent on a retry.
    const deviceChanged =
      useOnThisComputer === undefined
        ? undefined
        : await setModelGatewayUsedOnThisComputer(
            organizationId,
            useOnThisComputer,
          );
    try {
      signal.throwIfAborted();
      // "This computer" is saved here only, so a change to it alone sends nothing.
      if (Object.keys(patch).length > 0 || addDiscovered === true)
        await backend.write({
          expectedRevision: action.expectedRevision,
          patch,
          models,
          replaceModels: addDiscovered === true,
        });
    } finally {
      // The device choice is committed even when the hosted write fails or
      // the action is cancelled, so gateway policy follows it either way.
      if (deviceChanged !== undefined) {
        const { refreshLocalModelGatewayPolicy } =
          await import('../services/org-enforced-settings');
        await refreshLocalModelGatewayPolicy();
        // The key is unchanged, but its "This computer" status is not.
        if (deviceChanged) {
          const { sendToAllWindows } = await import('../lib/window-send');
          sendToAllWindows(
            IPC_CHANNELS.modelGatewayCredentialChanged,
            organizationId,
          );
        }
      }
    }
    if (action.discoveryId) discoveries.delete(action.discoveryId);
    return { status: 'updated', organizationId };
  } finally {
    clearTimeout(expires);
    stopAccountWatch();
    call.signal?.removeEventListener('abort', abort);
  }
}
