import { randomUUID } from 'node:crypto';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  CoreWorkspacePersonalUpgradeCreateOutcomeSchema,
  type CoreWorkspacePersonalUpgradeCreateOutcome,
  type CoreWorkspacePersonalUpgradeHostReply,
  type CoreWorkspacePersonalUpgradeHostRequest,
  type CoreWorkspacePersonalUpgradeHostRespondResult,
} from '@canopy/protocol/canopy-core';
import {
  readPersonalProjectConversionPolicy,
  personalOrganizationUpgradeCredentials,
} from '../canopy-cloud/personal-organization-upgrade';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { InvalidCanopyJsonError } from '../lib/canopy-json';
import { getOrgMemberCodeCreator } from '../lib/org-member-code-create-deps';
import { getOrgMemberMultiRepoCreator } from '../lib/org-member-multi-repo-create-deps';
import { getWorkspaceDir } from '../lib/paths';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import { sendToAllWindows } from '../lib/window-send';
import { getWorkspaceContextService } from '../lib/workspace-context-service';

/*
 * CAN-9912 L6: Electron main's responder for
 * `core.workspace.personalUpgrade.hostRequests` ->
 * `core.workspace.personalUpgrade.hostRespond`.
 *
 * Core-daemon owns `<data>/personal-organization-upgrade.json` and the durable
 * conversion state machine; this responder handles legacy local project
 * materialization (`createSingle`, `createMulti`) and desktop renderer
 * context-switch broadcasts (`notifyContextSwitched`) over the pinned proven
 * peer connection with zero host paths on the wire.
 */

export type PersonalUpgradeHostSendReply = (
  reply: CoreWorkspacePersonalUpgradeHostReply,
) => Promise<CoreWorkspacePersonalUpgradeHostRespondResult>;

export interface PersonalUpgradeHostResponderDeps {
  readonly now?: () => number;
  readonly getAccountState?: () => Promise<{
    readonly accountId: string | undefined;
    readonly epoch: number;
  }>;
  readonly loadCredentials?: (
    accountId: string,
  ) => ReturnType<typeof personalOrganizationUpgradeCredentials>;
  readonly readPolicy?: (
    accountId: string,
  ) => ReturnType<typeof readPersonalProjectConversionPolicy>;
  readonly resolveWorkspacePath?: (
    workspaceId: string,
    expectedKind: 'single-repo' | 'multi-repo',
  ) => Promise<string | undefined>;
  readonly createSingle?: ReturnType<typeof getOrgMemberCodeCreator>['create'];
  readonly createMulti?: ReturnType<
    typeof getOrgMemberMultiRepoCreator
  >['create'];
  readonly notifyAccountChanged?: () => void;
}

export interface PersonalUpgradeHostResponder {
  handle(
    request: CoreWorkspacePersonalUpgradeHostRequest,
    sendReply: PersonalUpgradeHostSendReply,
  ): Promise<void>;
  stop(): void;
}

class HostAccountChangedError extends Error {
  constructor() {
    super('account-changed');
  }
}

class HostDestinationUnavailableError extends Error {
  constructor() {
    super('Destination unavailable');
  }
}

async function defaultResolveWorkspacePath(
  workspaceId: string,
  expectedKind: 'single-repo' | 'multi-repo',
): Promise<string | undefined> {
  const snapshot = await readAllSidebarItemsSnapshot();
  if (
    snapshot.indexAuthority !== 'ok' &&
    snapshot.indexAuthority !== 'absent'
  ) {
    return undefined;
  }
  const item = snapshot.file.items.find((entry) => entry.id === workspaceId);
  if (!item || item.type !== expectedKind) return undefined;
  return item.type === 'single-repo'
    ? item.repoPath
    : (item.sourceRepoPath ?? getWorkspaceDir(item.id));
}

function defaultAccountState(): Promise<{
  readonly accountId: string | undefined;
  readonly epoch: number;
}> {
  const context = getWorkspaceContextService();
  const epoch = context.accountEpoch();
  return getCanopyCloudCredentials().then((credentials) => ({
    accountId:
      context.accountEpoch() === epoch ? credentials.account?.id : undefined,
    epoch,
  }));
}

function normalizeCreateOutcome(
  result:
    | Awaited<ReturnType<ReturnType<typeof getOrgMemberCodeCreator>['create']>>
    | Awaited<
        ReturnType<ReturnType<typeof getOrgMemberMultiRepoCreator>['create']>
      >,
): CoreWorkspacePersonalUpgradeCreateOutcome {
  if (result.ok) {
    return CoreWorkspacePersonalUpgradeCreateOutcomeSchema.parse({
      ok: true,
      organizationProjectId: result.organizationProjectId,
      localWorkspaceId: result.localWorkspaceId,
    });
  }
  const normalized = {
    ok: false as const,
    code: result.code,
    ...('reason' in result && result.reason !== undefined
      ? { reason: result.reason.slice(0, 2_048) }
      : {}),
    ...('repositories' in result && result.repositories !== undefined
      ? {
          repositories: result.repositories
            .slice(0, 256)
            .map((repo) => repo.slice(0, 512)),
        }
      : {}),
    ...('organizationProjectId' in result &&
    result.organizationProjectId !== undefined
      ? { organizationProjectId: result.organizationProjectId }
      : {}),
  };
  return CoreWorkspacePersonalUpgradeCreateOutcomeSchema.parse(normalized);
}

export function createPersonalUpgradeHostResponder(
  deps: PersonalUpgradeHostResponderDeps = {},
): PersonalUpgradeHostResponder {
  const now = deps.now ?? Date.now;
  const getAccountState = deps.getAccountState ?? defaultAccountState;
  const loadCredentials =
    deps.loadCredentials ?? personalOrganizationUpgradeCredentials;
  const readPolicy = deps.readPolicy ?? readPersonalProjectConversionPolicy;
  const resolveWorkspacePath =
    deps.resolveWorkspacePath ?? defaultResolveWorkspacePath;
  const notifyAccountChanged =
    deps.notifyAccountChanged ??
    ((): void => {
      sendToAllWindows(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, {
        requestId: randomUUID(),
      });
    });

  let stopped = false;

  async function safeReply(
    sendReply: PersonalUpgradeHostSendReply,
    reply: CoreWorkspacePersonalUpgradeHostReply,
  ): Promise<CoreWorkspacePersonalUpgradeHostRespondResult | null> {
    if (stopped) return null;
    try {
      return await sendReply(reply);
    } catch {
      return null;
    }
  }

  return {
    async handle(request, sendReply): Promise<void> {
      if (stopped || now() >= request.deadlineAtMs) return;

      if (request.method === 'notifyContextSwitched') {
        notifyAccountChanged();
        await safeReply(sendReply, {
          requestId: request.requestId,
          kind: 'notified',
        });
        return;
      }

      try {
        const initial = await getAccountState();
        if (initial.accountId !== request.accountId) {
          throw new HostAccountChangedError();
        }
        const credentialContext = await loadCredentials(request.accountId);
        const afterCreds = await getAccountState();
        if (
          afterCreds.accountId !== request.accountId ||
          afterCreds.epoch !== initial.epoch
        ) {
          throw new HostAccountChangedError();
        }

        const expectedKind =
          request.method === 'createSingle' ? 'single-repo' : 'multi-repo';
        const folderPath = await resolveWorkspacePath(
          request.workspaceId,
          expectedKind,
        );
        if (!folderPath) {
          await safeReply(sendReply, {
            requestId: request.requestId,
            kind: 'complete',
            outcome: { ok: false, code: 'unavailable' },
          });
          return;
        }

        const beforeMutation = async (): Promise<void> => {
          if (stopped || now() >= request.deadlineAtMs) {
            throw new Error('Personal upgrade host request expired');
          }
          const current = await getAccountState();
          if (
            current.accountId !== request.accountId ||
            current.epoch !== initial.epoch
          ) {
            throw new HostAccountChangedError();
          }
          const policy = await readPolicy(request.accountId);
          if (
            !policy.organizationIds.includes(request.organizationId) ||
            credentialContext.capabilities?.includes(
              'org-member-code-projects-v1',
            ) !== true
          ) {
            throw new HostDestinationUnavailableError();
          }
          const recheck = await getAccountState();
          if (
            recheck.accountId !== request.accountId ||
            recheck.epoch !== initial.epoch
          ) {
            throw new HostAccountChangedError();
          }
          const ack = await sendReply({
            requestId: request.requestId,
            kind: 'before-mutation',
          });
          if (!ack.ok) {
            if (ack.errorCode === 'account-changed') {
              throw new HostAccountChangedError();
            }
            if (ack.errorCode === 'destination-unavailable') {
              throw new HostDestinationUnavailableError();
            }
            throw new Error('Personal upgrade host fence rejected');
          }
        };

        const onMemberCreated = async (projectId: string): Promise<void> => {
          const ack = await sendReply({
            requestId: request.requestId,
            kind: 'member-created',
            projectId,
          });
          if (!ack.ok) {
            throw new Error(
              'Personal upgrade member-created checkpoint failed',
            );
          }
        };

        const createOptions = {
          scope: 'membership' as const,
          propagateErrors: true,
          beforeMutation,
          onMemberCreated,
          credentialContext,
        };

        const createSingleFn =
          deps.createSingle ??
          ((
            req,
            opts,
          ): ReturnType<ReturnType<typeof getOrgMemberCodeCreator>['create']> =>
            getOrgMemberCodeCreator().create(req, opts));
        const createMultiFn =
          deps.createMulti ??
          ((
            req,
            opts,
          ): ReturnType<
            ReturnType<typeof getOrgMemberMultiRepoCreator>['create']
          > => getOrgMemberMultiRepoCreator().create(req, opts));

        const result =
          request.method === 'createSingle'
            ? await createSingleFn(
                {
                  organizationId: request.organizationId,
                  name: request.workspaceName,
                  folderPath,
                  creationKey: request.creationKey,
                  ...(request.projectId !== undefined
                    ? { organizationProjectId: request.projectId }
                    : {}),
                },
                createOptions,
              )
            : await createMultiFn(
                {
                  organizationId: request.organizationId,
                  name: request.workspaceName,
                  localWorkspaceId: request.workspaceId,
                  folderPath,
                },
                createOptions,
              );

        const outcome = normalizeCreateOutcome(result);
        await safeReply(sendReply, {
          requestId: request.requestId,
          kind: 'complete',
          outcome,
        });
      } catch (error) {
        const code =
          error instanceof InvalidCanopyJsonError
            ? 'invalid-canopy-json'
            : error instanceof HostAccountChangedError ||
                (error instanceof Error && error.message === 'account-changed')
              ? 'account-changed'
              : error instanceof HostDestinationUnavailableError
                ? 'destination-unavailable'
                : 'failed';
        await safeReply(sendReply, {
          requestId: request.requestId,
          kind: 'error',
          code,
        });
      }
    },
    stop(): void {
      stopped = true;
    },
  };
}
