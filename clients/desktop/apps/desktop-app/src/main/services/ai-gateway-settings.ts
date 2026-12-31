import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { AiGatewayConnectionResult } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import {
  aiGatewayConnectSchema,
  type AiGatewayScope,
} from '@canopy/protocol/model-gateway';
import { z } from 'zod';
import {
  SettingsOperationError,
  settingsErrorCodeForStatus,
  type SettingsOperationName,
} from '@canopy/protocol/settings';
import type { SettingsBridgeSession } from '../canopy-cloud/settings-session';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { GatewayCredentialStorageUnavailableError } from '../lib/model-gateway-credential-store';
import { modelGatewayCredentialConnectSaved } from '../lib/model-gateway-credential-save-outcome';
import { LOCAL_MODEL_GATEWAY_ACCOUNT_ID } from '../lib/local-model-gateway-store';
import { accountUsesDeviceModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  ModelGatewayCustodyRepairError,
  ModelGatewayCustodyUnavailableError,
  probeModelGatewayCredentialInDaemon,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import {
  legacyModelGatewayCustodyError,
  modelGatewayCustodyAccount,
  modelGatewayCustodyErrorCode,
  readModelGatewayDeviceSnapshot,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
} from '@canopy/protocol/canopy-core';

async function probeConnectInCustody(
  input: {
    readonly organizationId: string;
    readonly baseUrl: string;
    readonly apiKey?: string;
    readonly gatewayId?: string;
    readonly kind?: AiGatewayKind;
  },
  expectedAccountId: string | null,
  signal?: AbortSignal,
): Promise<AiGatewayConnectionResult> {
  try {
    return await probeModelGatewayCredentialInDaemon(
      {
        expectedAccountId,
        organizationId: input.organizationId,
        baseUrl: input.baseUrl,
        ...(input.gatewayId ? { gatewayId: input.gatewayId } : {}),
        ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
        ...(input.kind ? { kind: input.kind } : {}),
      },
      undefined,
      signal,
    );
  } catch (error) {
    if (
      input.apiKey === undefined &&
      modelGatewayCustodyErrorCode(error) ===
        MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE
    )
      return { status: 'key_required' };
    throw legacyModelGatewayCustodyError(error);
  }
}

export function custodyConnectError(
  error: unknown,
): SettingsOperationError | null {
  if (modelGatewayCustodyErrorCode(error) === CANOPY_OUTCOME_UNKNOWN_CODE)
    return new SettingsOperationError({ code: 'uncertain' });
  if (error instanceof ModelGatewayCustodyRepairError)
    return new SettingsOperationError({
      code: 'failed',
      serverCode: MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded,
      message: error.message,
    });
  if (error instanceof ModelGatewayCustodyUnavailableError)
    return new SettingsOperationError({
      code: 'failed',
      serverCode: 'background_service_unavailable',
      message: error.message,
    });
  return null;
}

function connectSettingsError(error: unknown): SettingsOperationError {
  if (error instanceof GatewayCredentialStorageUnavailableError)
    return new SettingsOperationError({
      code: 'failed',
      serverCode: 'secure_storage_unavailable',
    });
  if (error instanceof SettingsOperationError) return error;
  return (
    custodyConnectError(error) ??
    new SettingsOperationError({
      code: 'failed',
      serverCode: 'secure_storage_failed',
    })
  );
}

async function readForDeviceConnect<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw custodyConnectError(error) ?? error;
  }
}

export async function requireDeviceAiGatewaySettings(): Promise<void> {
  await readModelGatewayDeviceSnapshot();
}
export async function authorizeDesktopGatewayScope(
  session: SettingsBridgeSession,
  scope: AiGatewayScope,
  intent: 'read' | 'connect' | 'update' = 'connect',
): Promise<string> {
  const current = await readCanopyCloudAccountWithStatus();
  if (
    current.status !== 'ok' ||
    current.entry?.account?.id !== session.accountId ||
    session.state === 'disposed'
  )
    throw new SettingsOperationError({ code: 'expired' });
  const response = await session.fetch(
    '/api/v1/settings/ai-gateway/authorize',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope, intent }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok)
    throw new SettingsOperationError({
      code: settingsErrorCodeForStatus(response.status, { write: false }),
      status: response.status,
      ...(response.status === 409 ? { serverCode: 'stale_scope' } : {}),
    });
  const value: unknown = await response.json();
  const result = z.object({ organizationId: z.uuid() }).safeParse(value);
  const expected =
    scope.kind === 'personal'
      ? scope.expectedOrganizationId
      : scope.organizationId;
  if (!result.success || result.data.organizationId !== expected)
    throw new SettingsOperationError({ code: 'invalid_response' });
  return expected;
}

export async function connectDesktopGateway(
  session: SettingsBridgeSession,
  name: SettingsOperationName,
  raw: unknown,
  signal?: AbortSignal,
): Promise<AiGatewayConnectionResult> {
  const personal = name === 'account.settings.ai-gateway.connect';
  const parsed = personal
    ? aiGatewayConnectSchema
        .extend({ expectedOrganizationId: z.uuid() })
        .parse(raw)
    : aiGatewayConnectSchema.extend({ organizationId: z.uuid() }).parse(raw);
  const scope: AiGatewayScope =
    'expectedOrganizationId' in parsed
      ? {
          kind: 'personal',
          expectedOrganizationId: parsed.expectedOrganizationId,
        }
      : { kind: 'organization', organizationId: parsed.organizationId };
  const organizationId = await authorizeDesktopGatewayScope(session, scope);
  const lifetime = new AbortController();
  const stopAccountWatch = subscribeCanopyCloudAccountChanges((next) => {
    if (
      next?.account?.id !== session.accountId ||
      (scope.kind === 'personal' &&
        next.personalOrganizationId !== organizationId)
    )
      lifetime.abort();
  });
  const connectionSignal = signal
    ? AbortSignal.any([signal, lifetime.signal])
    : lifetime.signal;
  const { enqueueModelGatewayCredentialSave } = await import('../ipc/settings');
  const gatewayId =
    parsed.gatewayId === undefined
      ? undefined
      : (normalizeUuid(parsed.gatewayId) ?? undefined);
  try {
    return await enqueueModelGatewayCredentialSave(
      organizationId,
      async (): Promise<AiGatewayConnectionResult> => {
        connectionSignal.throwIfAborted();
        const result = await probeConnectInCustody(
          {
            organizationId,
            baseUrl: parsed.baseUrl,
            ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
            ...(gatewayId ? { gatewayId } : {}),
            ...(parsed.kind ? { kind: parsed.kind } : {}),
          },
          session.accountId,
          connectionSignal,
        );
        if (result.status !== 'connected') return result;
        await authorizeDesktopGatewayScope(session, scope);
        if (parsed.apiKey && parsed.saveKey !== false) {
          const { saveModelGatewayCredentialInOrder } =
            await import('../ipc/settings');
          const save = await saveModelGatewayCredentialInOrder(
            {
              organizationId,
              baseUrl: result.baseUrl,
              apiKey: parsed.apiKey,
              ...(parsed.kind ? { kind: parsed.kind } : {}),
              ...(gatewayId ? { gatewayId } : {}),
            },
            {
              signal: connectionSignal,
              expectedAccountId: session.accountId,
              beforeSave: async () => {
                await authorizeDesktopGatewayScope(session, scope);
              },
            },
          );
          if (!modelGatewayCredentialConnectSaved(save))
            return { status: 'unreachable' };
        }
        return result;
      },
    );
  } catch (error) {
    throw connectSettingsError(error);
  } finally {
    stopAccountWatch();
  }
}

export async function requireDeviceGatewayScope(): Promise<void> {
  const current = await readCanopyCloudAccountWithStatus();
  if (current.status !== 'ok' || !accountUsesDeviceModelGateway(current.entry))
    throw new SettingsOperationError({
      code: 'failed',
      status: 409,
      serverCode: 'stale_scope',
    });
}

export async function connectDeviceGateway(
  raw: unknown,
  signal?: AbortSignal,
): Promise<AiGatewayConnectionResult> {
  await readForDeviceConnect(requireDeviceAiGatewaySettings);
  const parsed = aiGatewayConnectSchema
    .extend({ expectedOrganizationId: z.uuid() })
    .parse(raw);
  const { organizationId } = await readForDeviceConnect(() =>
    readModelGatewayDeviceSnapshot(),
  );
  if (parsed.expectedOrganizationId !== organizationId)
    throw new SettingsOperationError({
      code: 'failed',
      status: 409,
      serverCode: 'stale_scope',
    });
  await requireDeviceGatewayScope();
  const {
    enqueueModelGatewayCredentialSave,
    saveModelGatewayCredentialInOrder,
  } = await import('../ipc/settings');
  try {
    return await enqueueModelGatewayCredentialSave(
      organizationId,
      async (): Promise<AiGatewayConnectionResult> => {
        signal?.throwIfAborted();
        const { expectedAccountId } =
          await modelGatewayCustodyAccount(organizationId);
        await requireDeviceGatewayScope();
        const result = await probeConnectInCustody(
          {
            organizationId,
            baseUrl: parsed.baseUrl,
            ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
            ...(parsed.kind ? { kind: parsed.kind } : {}),
          },
          expectedAccountId,
          signal,
        );
        if (result.status !== 'connected') return result;
        if (parsed.apiKey) {
          const save = await saveModelGatewayCredentialInOrder(
            {
              organizationId,
              baseUrl: result.baseUrl,
              apiKey: parsed.apiKey,
              ...(parsed.kind ? { kind: parsed.kind } : {}),
            },
            {
              ...(signal ? { signal } : {}),
              expectedAccountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
              beforeSave: requireDeviceGatewayScope,
            },
          );
          if (!modelGatewayCredentialConnectSaved(save))
            return { status: 'unreachable' };
        }
        return result;
      },
    );
  } catch (error) {
    throw connectSettingsError(error);
  }
}
