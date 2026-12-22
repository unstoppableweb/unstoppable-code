import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { UnsupportedInstructionLayoutError } from '@canopy/core-runtime/node/workspace/instruction-files';
import type {
  ChatProjectClaudeMdResponse,
  ChatProjectTemplateShareInfo,
  CoworkSidebarItem,
  SaveChatProjectClaudeMdResult,
} from '@canopy/desktop-shared/types';
import {
  normalizePinnedShareablePluginRef,
  type PipelinePackageRef,
  type PinnedShareablePluginRef,
  type PublicWorkspaceTemplateShareSnapshot,
  type SharedWorkspaceTemplateDocument,
  type WorkspaceTemplateShareAudience,
} from '@canopy/protocol';
import {
  CORE_COWORK_CHAT_PROJECT_GRANTS,
  type CanopyCallerDescriptor,
  type CoreCoworkOrgDefaultEnsureParams,
  type CoreCoworkOrgDefaultEnsureResult,
  type CoreCoworkProvisionParams,
  type CoreCoworkTemplateInstallApplyParams,
  type CoreCoworkTemplateShareRecordParams,
  type CoreTemplateShareDocumentBuildParams,
  type CoreTemplateShareDocumentBuildResult,
  readCoworkFolderMissing,
} from '@canopy/protocol/canopy-core';
import {
  CanopyCloudClientError,
  type CanopyCloudClientErrorCode,
} from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import {
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from './canopy-cloud-account-store';
import {
  daemonHostPlatform,
  daemonUnavailableError,
} from './daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for Cowork (chat project) instructions,
 * template sharing (Cloud + plugin pins + W5 manifest metadata), default
 * Cowork workspace provisioning, and organization default Chats binding
 * (CAN-9912 L6).
 *
 * Every operation runs on `core-daemon` as the launching desktop's proven
 * peer across macOS, Linux, and Windows (`win32: true`).
 */
export const DAEMON_COWORK_CHAT_PROJECT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_COWORK_CHAT_PROJECT_CLIENT_ID =
  'electron-main:cowork-chat-project';

const owner = new AbortController();

type CallerGrants = readonly CanopyCallerDescriptor['grants'][number][];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function selectDaemonCoworkChatProject(): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null &&
    DAEMON_COWORK_CHAT_PROJECT_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function isCloudErrorCode(value: unknown): value is CanopyCloudClientErrorCode {
  return (
    value === 'cloud-not-configured' ||
    value === 'missing-api-key' ||
    value === 'unsupported-capability' ||
    value === 'http-error' ||
    value === 'network-error'
  );
}

function stripHttpPrefix(message: string): string {
  return message.replace(/^HTTP \d{3}: /, '');
}

function mapCloudClientError(error: CanopyClientError): Error | null {
  const { code, message, details } = error.payload;
  if (
    code !== 'core.workspace.templateShare.cloudError' &&
    code !== 'core.workspace.templateShare.unauthenticated'
  ) {
    return null;
  }
  const d = isRecord(details) ? details : {};
  const cloudCode: CanopyCloudClientErrorCode = isCloudErrorCode(
    d.cloudErrorCode,
  )
    ? d.cloudErrorCode
    : code === 'core.workspace.templateShare.unauthenticated'
      ? 'missing-api-key'
      : 'network-error';
  const httpStatus =
    typeof d.httpStatus === 'number' ? d.httpStatus : undefined;
  const serverCode =
    typeof d.serverCode === 'string' ? d.serverCode : undefined;
  const serverReason =
    typeof d.serverReason === 'string' ? d.serverReason : undefined;
  const requestId = typeof d.requestId === 'string' ? d.requestId : undefined;
  const retryAfterMs =
    typeof d.retryAfterMs === 'number' ? d.retryAfterMs : undefined;
  const isValidatedServerError = d.isValidatedServerError === true;
  const reconstructed = new CanopyCloudClientError(
    cloudCode,
    stripHttpPrefix(message),
    httpStatus,
    serverCode,
    undefined,
    isValidatedServerError,
    retryAfterMs,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    serverReason,
    requestId,
  );
  if (d.failedRead === true) {
    reconstructed.failedRead = true;
  }
  return reconstructed;
}

/**
 * The daemon context a Cowork operation runs under, or the typed refusal
 * when core-daemon can't serve it: latched, platform off, unreachable, or
 * serving another data root.
 */
async function coworkDaemonContext(): Promise<{
  authorityId: string;
  canonicalDataRoot: string;
}> {
  if (!selectDaemonCoworkChatProject()) {
    throw daemonUnavailableError();
  }
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw daemonUnavailableError();
  }
  return context;
}

/**
 * CAN-9908: refuses a template or Blueprint install, with the same typed
 * error its seed would get, before it creates any project when core-daemon
 * can't seed it, so an install never strands an empty project.
 */
export async function requireCoworkTemplateInstallDaemon(): Promise<void> {
  await coworkDaemonContext();
}

async function onCoworkDaemonSession<T>(
  grants: CallerGrants,
  run: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const context = await coworkDaemonContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: DAEMON_COWORK_CHAT_PROJECT_CLIENT_ID,
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session);
  } catch (error) {
    if (session.signal.aborted && !owner.signal.aborted) {
      throw markUnreachable(error, 'connection_lost');
    }
    throw error;
  }
}

async function resolveExpectedCloudAccountId(): Promise<string> {
  let accountId = peekCanopyCloudAccountId() ?? undefined;
  if (accountId === undefined) {
    const state = await loadCanopyCloudAccountPublicState().catch(() => null);
    if (!state || (state.read && state.read !== 'ok')) {
      throw new CanopyCloudClientError(
        'network-error',
        'The cloud account store is temporarily unavailable.',
      );
    }
    accountId = state.account?.id ?? undefined;
  }
  if (!accountId) {
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Sign in to Canopy Cloud to continue.',
    );
  }
  return accountId;
}

async function onAuthenticatedCloudDaemonSession<T>(
  grants: CallerGrants,
  run: (
    session: ElectronDaemonClient,
    expectedCloudAccountId: string,
    signal: AbortSignal,
  ) => Promise<T>,
  options: { readonly optionalAccount?: boolean } = {},
): Promise<T> {
  let expectedCloudAccountId: string | undefined;
  if (options.optionalAccount) {
    expectedCloudAccountId = peekCanopyCloudAccountId() ?? undefined;
    if (expectedCloudAccountId === undefined) {
      const state = await loadCanopyCloudAccountPublicState().catch(() => null);
      expectedCloudAccountId = state?.account?.id ?? undefined;
    }
  } else {
    expectedCloudAccountId = await resolveExpectedCloudAccountId();
  }

  const changed = new AbortController();
  const unsubscribe = subscribeCanopyCloudAccountChanges((entry) => {
    const nextId = entry?.account?.id?.trim();
    const normalizedNext =
      nextId !== undefined && nextId.length > 0 ? nextId : undefined;
    if (normalizedNext !== expectedCloudAccountId) {
      changed.abort();
    }
  });
  try {
    return await onCoworkDaemonSession(grants, async (session) => {
      if (expectedCloudAccountId !== undefined) {
        const accountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
          DAEMON_DOMAIN_IDS.cloudAccount,
        );
        if (accountRoute) {
          const admitted = await accountRoute.admissionIdentity(session);
          if (session.signal.aborted) throw daemonUnavailableError();
          if (!admitted) {
            if (accountRoute.admissionRefused(session)) {
              const entry = peekCanopyCloudAccount();
              if (
                entry?.account?.id === expectedCloudAccountId &&
                isCanopyCloudSessionExpired(entry)
              ) {
                throw new CanopyCloudClientError(
                  'missing-api-key',
                  'Sign in to Canopy Cloud to continue.',
                );
              }
            }
            if (!options.optionalAccount) {
              throw daemonUnavailableError();
            }
          }
        }
      }
      const signal = AbortSignal.any([changed.signal, session.signal]);
      return run(session, expectedCloudAccountId ?? '', signal);
    });
  } catch (error) {
    if (error instanceof CanopyClientError) {
      const mapped = mapCloudClientError(error);
      if (mapped) throw mapped;
    }
    const reason = daemonUnreachableReason(error);
    if (reason) {
      throw new CanopyCloudClientError(
        'network-error',
        'Unable to reach the background service.',
      );
    }
    throw error;
  } finally {
    unsubscribe();
  }
}

// ---------------------------------------------------------------------------
// Instructions (chat-project:load-claude-md, chat-project:save-claude-md)
// ---------------------------------------------------------------------------

function mapInstructionsClientError(
  error: unknown,
  onChanged: (message: string) => Error,
): never {
  if (error instanceof CanopyClientError) {
    const { code, message, details } = error.payload;
    if (code === 'core.workspace.cowork.folderMissing') {
      const missing = readCoworkFolderMissing(details);
      if (missing) throw CoworkFolderMissingError.fromPayload(missing);
    }
    if (code === 'core.workspace.cowork.instructions.unsupportedLayout') {
      throw new UnsupportedInstructionLayoutError(message);
    }
    if (code === 'core.workspace.cowork.instructions.changed') {
      throw onChanged(message);
    }
    throw new CanopyOperationError(error.payload, error);
  }
  throw error;
}

export async function loadCoworkInstructionsInDaemon(
  workspaceId: string,
  onChanged: (message: string) => Error,
): Promise<ChatProjectClaudeMdResponse> {
  try {
    return await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsRead],
      (session) =>
        session.query('core.workspace.cowork.instructions.load', {
          workspaceId,
        }),
    );
  } catch (error) {
    return mapInstructionsClientError(error, onChanged);
  }
}

export async function saveCoworkInstructionsInDaemon(
  workspaceId: string,
  request: { readonly content: string; readonly revision: string },
  onChanged: (message: string) => Error,
): Promise<SaveChatProjectClaudeMdResult> {
  try {
    return await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsWrite],
      (session) =>
        session.instruction('core.workspace.cowork.instructions.save', {
          workspaceId,
          content: request.content,
          revision: request.revision,
        }),
    );
  } catch (error) {
    return mapInstructionsClientError(error, onChanged);
  }
}

// ---------------------------------------------------------------------------
// Template sharing (chat-project:template-share-{get,publish,revoke})
// ---------------------------------------------------------------------------

function isPublicWorkspaceTemplateShareSnapshot(
  value: unknown,
): value is PublicWorkspaceTemplateShareSnapshot {
  return (
    isRecord(value) &&
    value.entity === 'workspace' &&
    typeof value.externalId === 'string' &&
    typeof value.contentHash === 'string' &&
    isRecord(value.template) &&
    (value.authorUsername === null ||
      typeof value.authorUsername === 'string') &&
    typeof value.updatedAt === 'string'
  );
}

function isCoworkSidebarItemPayload(
  value: unknown,
): value is CoworkSidebarItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    value.type === 'cowork' &&
    typeof value.color === 'string' &&
    typeof value.collapsed === 'boolean' &&
    typeof value.order === 'number'
  );
}

export async function getTemplateShareSnapshotInDaemon(
  externalId: string,
  expectedContentHash?: string,
  options: { readonly readPluginPins?: boolean } = {},
): Promise<PublicWorkspaceTemplateShareSnapshot> {
  const result = await onAuthenticatedCloudDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
    (session, expectedCloudAccountId, signal) =>
      session.query(
        'core.workspace.templateShare.snapshot.get',
        {
          externalId,
          ...(expectedContentHash !== undefined && { expectedContentHash }),
          ...(options.readPluginPins !== undefined && {
            readPluginPins: options.readPluginPins,
          }),
        },
        {
          signal,
          ...(expectedCloudAccountId.length > 0 && {
            metadata: { expectedCloudAccountId },
          }),
        },
      ),
    { optionalAccount: true },
  );
  if (!isPublicWorkspaceTemplateShareSnapshot(result.snapshot)) {
    throw new CanopyCloudClientError(
      'network-error',
      'Invalid template share snapshot payload.',
    );
  }
  return result.snapshot;
}

export async function buildWorkspaceTemplateDocumentInDaemon(
  params: CoreTemplateShareDocumentBuildParams,
): Promise<CoreTemplateShareDocumentBuildResult> {
  const peeked = peekCanopyCloudAccountId()?.trim();
  let expectedCloudAccountId =
    peeked !== undefined && peeked.length > 0 ? peeked : undefined;
  if (expectedCloudAccountId === undefined) {
    const state = await loadCanopyCloudAccountPublicState().catch(() => null);
    if (!state || (state.read && state.read !== 'ok')) {
      throw new Error('The cloud account store is temporarily unavailable.');
    }
    const loadedId = state.account?.id?.trim();
    expectedCloudAccountId =
      loadedId !== undefined && loadedId.length > 0 ? loadedId : undefined;
  }
  const changed = new AbortController();
  const unsubscribe = subscribeCanopyCloudAccountChanges((entry) => {
    const nextId = entry?.account?.id?.trim();
    const normalizedNext =
      nextId !== undefined && nextId.length > 0 ? nextId : undefined;
    if (normalizedNext !== expectedCloudAccountId) {
      changed.abort();
    }
  });
  try {
    return await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
      async (session) => {
        if (expectedCloudAccountId !== undefined) {
          const accountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
            DAEMON_DOMAIN_IDS.cloudAccount,
          );
          if (accountRoute) {
            const admitted = await accountRoute.admissionIdentity(session);
            if (session.signal.aborted) throw daemonUnavailableError();
            if (!admitted) {
              if (accountRoute.admissionRefused(session)) {
                const entry = peekCanopyCloudAccount();
                if (
                  entry?.account?.id === expectedCloudAccountId &&
                  isCanopyCloudSessionExpired(entry)
                ) {
                  throw new CanopyCloudClientError(
                    'missing-api-key',
                    'Sign in to Canopy Cloud to continue.',
                  );
                }
              }
              throw daemonUnavailableError();
            }
          }
        }
        if (changed.signal.aborted) {
          throw new Error(
            'The active account changed while building the template.',
          );
        }
        const signal = AbortSignal.any([changed.signal, session.signal]);
        return session.query(
          'core.workspace.templateShare.document.build',
          params,
          {
            signal,
            ...(expectedCloudAccountId !== undefined && {
              metadata: { expectedCloudAccountId },
            }),
          },
        );
      },
    );
  } catch (error) {
    if (error instanceof CanopyClientError) {
      const mapped = mapCloudClientError(error);
      if (mapped) throw mapped;
      const { code, message } = error.payload;
      if (
        code === 'core.workspace.templateShare.resourceContextDenied' ||
        code === 'core.workspace.templateShare.unavailable'
      ) {
        throw new Error(message);
      }
      throw new CanopyOperationError(error.payload, error);
    }
    throw error;
  } finally {
    unsubscribe();
  }
}

export async function resolveReviewedTemplatePinsInDaemon(
  refs: readonly PinnedShareablePluginRef[],
): Promise<PinnedShareablePluginRef[]> {
  const result = await onCoworkDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead],
    (session) =>
      session.query('core.workspace.templateShare.pins.resolve', {
        refs: [...refs],
      }),
  );
  return result.refs.map((entry, idx) => {
    try {
      return normalizePinnedShareablePluginRef(entry);
    } catch {
      const original = refs[idx];
      if (!original) {
        throw new Error('Invalid plugin pin resolution response');
      }
      if (original.type !== 'plugin' && original.type !== 'claude_plugin') {
        return original;
      }
      const unpinned = { ...original };
      delete unpinned.revision;
      return unpinned;
    }
  });
}

export interface TemplateSharePackageInput {
  audience?: WorkspaceTemplateShareAudience;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export async function createTemplateShareInDaemon(
  document: SharedWorkspaceTemplateDocument,
  clientPublicationKey: string,
  packageInput: TemplateSharePackageInput = {},
): Promise<Omit<ChatProjectTemplateShareInfo, 'upToDate'>> {
  return onAuthenticatedCloudDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
    (session, expectedCloudAccountId, signal) => {
      noteCloudWriteSent();
      return session.instruction(
        'core.workspace.templateShare.desktop.create',
        {
          document,
          clientPublicationKey,
          ...(packageInput.audience !== undefined && {
            audience: packageInput.audience,
          }),
          ...(packageInput.teamId !== undefined && {
            teamId: packageInput.teamId,
          }),
          ...(packageInput.organizationId !== undefined && {
            organizationId: packageInput.organizationId,
          }),
          ...(packageInput.capabilityPackage !== undefined && {
            capabilityPackage: packageInput.capabilityPackage,
          }),
          ...(packageInput.committedPackageUploadId !== undefined && {
            committedPackageUploadId: packageInput.committedPackageUploadId,
          }),
        },
        {
          signal,
          metadata: { expectedCloudAccountId },
        },
      );
    },
  );
}

export async function republishTemplateShareInDaemon(
  externalId: string,
  document: SharedWorkspaceTemplateDocument,
  packageInput: TemplateSharePackageInput = {},
): Promise<{ pinnedContentHash: string }> {
  return onAuthenticatedCloudDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
    (session, expectedCloudAccountId, signal) => {
      noteCloudWriteSent();
      return session.instruction(
        'core.workspace.templateShare.desktop.republish',
        {
          externalId,
          document,
          ...(packageInput.audience !== undefined && {
            audience: packageInput.audience,
          }),
          ...(packageInput.teamId !== undefined && {
            teamId: packageInput.teamId,
          }),
          ...(packageInput.organizationId !== undefined && {
            organizationId: packageInput.organizationId,
          }),
          ...(packageInput.capabilityPackage !== undefined && {
            capabilityPackage: packageInput.capabilityPackage,
          }),
          ...(packageInput.committedPackageUploadId !== undefined && {
            committedPackageUploadId: packageInput.committedPackageUploadId,
          }),
        },
        {
          signal,
          metadata: { expectedCloudAccountId },
        },
      );
    },
  );
}

export async function revokeTemplateShareInDaemon(
  externalId: string,
): Promise<void> {
  await onAuthenticatedCloudDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
    (session, expectedCloudAccountId, signal) => {
      noteCloudWriteSent();
      return session.instruction(
        'core.workspace.templateShare.desktop.revoke',
        { externalId },
        {
          signal,
          metadata: { expectedCloudAccountId },
        },
      );
    },
  );
}

export async function recordCoworkTemplateShareInDaemon(
  params: CoreCoworkTemplateShareRecordParams,
): Promise<void> {
  try {
    await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite],
      (session) =>
        session.instruction(
          'core.workspace.cowork.templateShare.record',
          params,
        ),
    );
  } catch (error) {
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Provisioning & Org Default (chat-project:list, ensure-org-default-cowork)
// ---------------------------------------------------------------------------

export interface DaemonCoworkProvisionOutcome {
  readonly item: CoworkSidebarItem;
  readonly scaffold: boolean;
  readonly notify: boolean;
}

export async function provisionCoworkWorkspaceInDaemon(
  params: CoreCoworkProvisionParams,
): Promise<DaemonCoworkProvisionOutcome> {
  try {
    const result = await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
      (session) =>
        session.instruction('core.workspace.cowork.provision', params),
    );
    if (!isCoworkSidebarItemPayload(result.item)) {
      throw new Error('Invalid Cowork workspace provision response');
    }
    return {
      item: result.item,
      scaffold: result.scaffold,
      notify: result.notify,
    };
  } catch (error) {
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    throw error;
  }
}

/**
 * CAN-9908: seeds a Cowork workspace from a template or Blueprint, or
 * completes a template install, as one daemon commit
 * (`core.workspace.cowork.templateInstall.apply`). No in-process fallback:
 * Electron main writes no W5 record or instructions file for it.
 */
export async function applyCoworkTemplateInstallInDaemon(
  params: CoreCoworkTemplateInstallApplyParams,
): Promise<CoworkSidebarItem> {
  try {
    const result = await onCoworkDaemonSession(
      [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
      (session) =>
        session.instruction(
          'core.workspace.cowork.templateInstall.apply',
          params,
        ),
    );
    if (!isCoworkSidebarItemPayload(result.item)) {
      throw new Error('Invalid Cowork template install response');
    }
    return result.item;
  } catch (error) {
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    throw error;
  }
}

export async function ensureOrgDefaultCoworkInDaemon(
  params: CoreCoworkOrgDefaultEnsureParams,
): Promise<CoreCoworkOrgDefaultEnsureResult> {
  return onAuthenticatedCloudDaemonSession(
    [CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite],
    (session, expectedCloudAccountId, signal) =>
      session.instruction('core.workspace.cowork.orgDefault.ensure', params, {
        signal,
        metadata: { expectedCloudAccountId },
      }),
  );
}
