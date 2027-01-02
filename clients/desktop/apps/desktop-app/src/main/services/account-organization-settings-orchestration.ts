import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { UpgradePersonalOrganizationRequestSchema } from '@canopy/protocol/organizations';
import {
  SettingsOperationError,
  settingsErrorCodeForStatus,
  settingsOperation,
  settingsOperationRequest,
  type SettingsOperationName,
} from '@canopy/protocol/settings';
import { ACCOUNT_SETTINGS_OPERATIONS } from '@canopy/protocol/settings/operations-account';
import { ORGANIZATION_SETTINGS_OPERATIONS } from '@canopy/protocol/settings/operations-organization';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import type { PersonalOrganizationUpgradeService } from './personal-organization-upgrade';
import {
  createWebCoreOrganizationDefaultsSettingsCalls,
  createWebCoreOrganizationTranscriptSettingsCalls,
  createWebCoreProjectSetupSettingsCalls,
} from '../organization-capabilities/web-core-calls';
import { organizationTranscriptsOrchestration } from './organization-transcripts-settings';
import { organizationConnectionsOrchestration } from './organization-connections-settings';
import type { OrganizationConnectionsCalls } from '../shared-connections/organization-connections-calls';
import {
  projectDefaultsOrchestration,
  projectDefaultsUpdateOrganizationId,
} from './organization-project-defaults-settings';
import {
  projectSetupOrchestration,
  projectSetupUpdateProjectId,
} from './organization-project-setup-settings';
import type {
  SettingsOrchestratedOperation,
  SettingsOrchestrationResolver,
  SettingsWriteFollowUp,
  SettingsWriteFollowUpResolver,
} from './account-organization-settings';

const PROMOTION_PATH =
  /^\/api\/(?:v1\/organizations|account\/organizations)\/([^/?#]+)\/upgrade$/;

function promotionOrganizationId(
  name: SettingsOperationName,
  validatedInput: unknown,
): string | null {
  const operation = settingsOperation(name);
  if (operation.kind !== 'write' || operation.transport !== 'backend')
    return null;
  const request = settingsOperationRequest(name, validatedInput);
  if (request.method !== 'POST') return null;
  const match = PROMOTION_PATH.exec(request.path);
  return match?.[1] === undefined ? null : decodeURIComponent(match[1]);
}

function settingsErrorFromCloud(error: unknown): Error {
  if (error instanceof Error && error.message === 'account-changed')
    return new SettingsOperationError({ code: 'expired' });
  if (!(error instanceof CanopyCloudClientError))
    return error instanceof Error ? error : new Error('Promotion failed');
  if (error.code === 'network-error')
    return new SettingsOperationError({ code: 'uncertain' });
  if (error.code === 'missing-api-key')
    return new SettingsOperationError({ code: 'unauthenticated' });
  if (error.status === undefined)
    return new SettingsOperationError({ code: 'failed' });
  return new SettingsOperationError({
    code: settingsErrorCodeForStatus(error.status, { write: true }),
    status: error.status,
    ...(error.serverCode === undefined ? {} : { serverCode: error.serverCode }),
  });
}

async function getOrganizationConnectionsCalls(): Promise<OrganizationConnectionsCalls> {
  return (
    await import('../shared-connections/organization-connections-calls')
  ).createWebCoreOrganizationConnectionsCalls();
}

async function getService(): Promise<PersonalOrganizationUpgradeService> {
  return (
    await import('./personal-organization-upgrade-host')
  ).getPersonalOrganizationUpgradeService();
}

export function createSettingsOrchestratedOperations(): SettingsOrchestrationResolver {
  return (name, validatedInput): SettingsOrchestratedOperation | null => {
    const connections = organizationConnectionsOrchestration(
      name,
      validatedInput,
      getOrganizationConnectionsCalls,
    );
    if (connections !== null) return connections;
    const projectDefaults = projectDefaultsOrchestration(
      name,
      validatedInput,
      () => Promise.resolve(createWebCoreOrganizationDefaultsSettingsCalls()),
    );
    if (projectDefaults !== null) return projectDefaults;
    const projectSetup = projectSetupOrchestration(name, validatedInput, () =>
      Promise.resolve(createWebCoreProjectSetupSettingsCalls()),
    );
    if (projectSetup !== null) return projectSetup;
    const transcripts = organizationTranscriptsOrchestration(
      name,
      validatedInput,
      () => Promise.resolve(createWebCoreOrganizationTranscriptSettingsCalls()),
    );
    if (transcripts !== null) return transcripts;
    const organizationId = promotionOrganizationId(name, validatedInput);
    if (organizationId === null) return null;
    const body = UpgradePersonalOrganizationRequestSchema.safeParse(
      settingsOperationRequest(name, validatedInput).body,
    );
    if (!body.success || body.data.organizationId !== organizationId)
      return null;
    return async (): Promise<unknown> => {
      try {
        const outcome = await (await getService()).promote(body.data);
        return outcome.promotion;
      } catch (error) {
        throw settingsErrorFromCloud(error);
      }
    };
  };
}

export interface SettingsWriteFollowUpEffects {
  refresh: SettingsWriteFollowUp;
  refreshWithRetry(operationName: SettingsOperationName): Promise<void>;
  clearRemovedGatewayKey(
    organizationId: string,
    accountId: string,
    gatewayId?: string,
  ): Promise<unknown>;
  refreshOrganizationCapabilities(organizationId: string): Promise<void>;
  refreshProjectCapabilities(projectId: string): Promise<void>;
}

async function finishWorkspaceContextProcessing(): Promise<void> {
  const { getWorkspaceContextService } =
    await import('../lib/workspace-context-service');
  await getWorkspaceContextService().whenIdle();
}

const DEFAULT_SETTINGS_WRITE_FOLLOW_UP_EFFECTS: SettingsWriteFollowUpEffects = {
  refresh: async (): Promise<void> => {
    const { reprobeAndApplyCanopyCloudEnforcedSettings } =
      await import('../ipc/settings');
    await reprobeAndApplyCanopyCloudEnforcedSettings();
    await finishWorkspaceContextProcessing();
  },
  refreshWithRetry: async (operationName): Promise<void> => {
    const { refreshAccountAfterSettingsWrite } =
      await import('../ipc/settings');
    await refreshAccountAfterSettingsWrite(operationName);
    await finishWorkspaceContextProcessing();
  },
  clearRemovedGatewayKey: async (organizationId, accountId, gatewayId) => {
    const { clearModelGatewayCredentialForRemovedGateway } =
      await import('../ipc/settings');
    const removed =
      gatewayId ?? (await currentDefaultGatewayId(organizationId));
    return clearModelGatewayCredentialForRemovedGateway(
      organizationId,
      accountId,
      undefined,
      removed === undefined ? undefined : { gatewayId: removed },
    );
  },
  refreshOrganizationCapabilities: async (organizationId) => {
    const { refreshOrganizationCapabilities } =
      await import('../organization-capabilities/service');
    await refreshOrganizationCapabilities(organizationId);
  },
  refreshProjectCapabilities: async (projectId) => {
    const { refreshProjectCapabilities } =
      await import('../organization-capabilities/service');
    await refreshProjectCapabilities(projectId);
  },
};

async function currentDefaultGatewayId(
  organizationId: string,
): Promise<string | undefined> {
  const { readCanopyCloudAccountWithStatus } =
    await import('../lib/canopy-cloud-account-store');
  const read = await readCanopyCloudAccountWithStatus();
  if (
    read.status !== 'ok' ||
    !read.entry?.capabilities.includes(AI_GATEWAY_LIST_CAPABILITY)
  )
    return undefined;
  const { defaultModelGatewayId } =
    await import('../lib/model-gateway-credential-store');
  return defaultModelGatewayId(read.entry, organizationId);
}

function removedListGateway(
  name: SettingsOperationName,
  validatedInput: unknown,
): { organizationId: string; gatewayId: string } | null {
  if (name === 'account.settings.ai-gateways.remove') {
    const input =
      ACCOUNT_SETTINGS_OPERATIONS[name].input.safeParse(validatedInput);
    return input.success
      ? {
          organizationId: input.data.expectedOrganizationId,
          gatewayId: input.data.gatewayId,
        }
      : null;
  }
  if (name === 'organization.settings.ai-gateways.remove') {
    const input =
      ORGANIZATION_SETTINGS_OPERATIONS[name].input.safeParse(validatedInput);
    return input.success
      ? {
          organizationId: input.data.organizationId,
          gatewayId: input.data.gatewayId,
        }
      : null;
  }
  return null;
}

function removedGatewayOrganizationId(
  name: SettingsOperationName,
  validatedInput: unknown,
): string | null {
  if (name === 'account.settings.ai-gateway.update') {
    const input =
      ACCOUNT_SETTINGS_OPERATIONS[name].input.safeParse(validatedInput);
    return input.success && input.data.baseUrl === null
      ? input.data.expectedOrganizationId
      : null;
  }
  if (name === 'organization.settings.policies.update') {
    const input =
      ORGANIZATION_SETTINGS_OPERATIONS[name].input.safeParse(validatedInput);
    return input.success && input.data.modelGatewayBaseUrl === null
      ? input.data.organizationId
      : null;
  }
  return null;
}

function inBackground(
  operation: SettingsOperationName,
  refresh: () => Promise<void>,
): SettingsWriteFollowUp {
  return (): Promise<void> => {
    void refresh().catch((error: unknown) => {
      logMainProcessWarn(
        '[settings] Organization capabilities refresh failed',
        {
          operation,
          errorName:
            error instanceof Error ? error.constructor.name : typeof error,
        },
      );
    });
    return Promise.resolve();
  };
}

export function createSettingsWriteFollowUps(
  overrides: Partial<SettingsWriteFollowUpEffects> = {},
): SettingsWriteFollowUpResolver {
  const effects: SettingsWriteFollowUpEffects = {
    ...DEFAULT_SETTINGS_WRITE_FOLLOW_UP_EFFECTS,
    ...overrides,
  };
  return (name, validatedInput, accountId): SettingsWriteFollowUp | null => {
    switch (name) {
      case 'account.settings.ai-gateway.update':
      case 'organization.settings.policies.update': {
        const removedOrganizationId = removedGatewayOrganizationId(
          name,
          validatedInput,
        );
        if (removedOrganizationId === null)
          return () => effects.refreshWithRetry(name);
        return async (): Promise<void> => {
          try {
            await effects.clearRemovedGatewayKey(
              removedOrganizationId,
              accountId,
            );
          } catch (error) {
            logMainProcessWarn(
              '[settings] Removed AI gateway key clear failed',
              {
                operation: name,
                organizationId: removedOrganizationId,
                errorName:
                  error instanceof Error
                    ? error.constructor.name
                    : typeof error,
              },
            );
          }
          await effects.refreshWithRetry(name);
        };
      }
      case 'account.settings.ai-gateways.create':
      case 'account.settings.ai-gateways.update':
      case 'account.settings.ai-gateways.make-default':
      case 'organization.settings.ai-gateways.create':
      case 'organization.settings.ai-gateways.update':
      case 'organization.settings.ai-gateways.make-default':
        return () => effects.refreshWithRetry(name);
      case 'account.settings.ai-gateways.remove':
      case 'organization.settings.ai-gateways.remove': {
        const removed = removedListGateway(name, validatedInput);
        if (removed === null) return () => effects.refreshWithRetry(name);
        return async (): Promise<void> => {
          try {
            await effects.clearRemovedGatewayKey(
              removed.organizationId,
              accountId,
              removed.gatewayId,
            );
          } catch (error) {
            logMainProcessWarn(
              '[settings] Removed AI gateway key clear failed',
              {
                operation: name,
                organizationId: removed.organizationId,
                errorName:
                  error instanceof Error
                    ? error.constructor.name
                    : typeof error,
              },
            );
          }
          await effects.refreshWithRetry(name);
        };
      }
      case 'organization.create':
      case 'organization.delete':
      case 'organization.leave':
        return effects.refresh;
      case 'organization.settings.projectDefaults.update':
      case 'organization.settings.recommendedConnectors.projects': {
        const organizationId = projectDefaultsUpdateOrganizationId(
          name,
          validatedInput,
        );
        if (organizationId === null) return null;
        return inBackground(name, () =>
          effects.refreshOrganizationCapabilities(organizationId),
        );
      }
      case 'organization.projects.setup.update': {
        const projectId = projectSetupUpdateProjectId(name, validatedInput);
        if (projectId === null) return null;
        return inBackground(name, () =>
          effects.refreshProjectCapabilities(projectId),
        );
      }
      case 'organization.invitations.respond': {
        const input =
          ORGANIZATION_SETTINGS_OPERATIONS[name].input.safeParse(
            validatedInput,
          );
        return input.success && input.data.action === 'accept'
          ? effects.refresh
          : null;
      }
      default:
        return null;
    }
  };
}
