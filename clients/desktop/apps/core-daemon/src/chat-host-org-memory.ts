import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_TURN_ORG_MEMORY_INSTRUCTION_DEFINITIONS,
  type CoreChatTurnOrgMemoryRecordResult,
} from '@canopy/protocol/canopy-core';
import { normalizeOrganizationExternalId } from '@canopy/protocol/canopy-server/account-snapshot';
import { createHash } from 'node:crypto';
import {
  applyOrgMemoryDisclosure,
  isTurnNotHeldError,
} from './chat-turn-frame-writer';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';
import { isOrgMemoryAllowedForRecord } from './org-memory-feedback';

export const DAEMON_CHAT_ORG_MEMORY_OPERATIONS = [
  'core.chat.turn.orgMemory.record',
] as const satisfies readonly (keyof typeof CORE_CHAT_TURN_ORG_MEMORY_INSTRUCTION_DEFINITIONS)[];

export type ReadOrgMemoryCustody = () => Promise<CloudAccountAuthorityRead>;

export function orgMemoryDisclosureMutationId(
  chatId: string,
  userMessageId: string,
): string {
  return (
    'org-memory-disclosure:' +
    createHash('sha256')
      .update(JSON.stringify([chatId, userMessageId]))
      .digest('hex')
  );
}

function custodyUnavailable(): never {
  throw new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.chat.turn.orgMemory.custodyUnavailable',
    message: 'The account record could not be read. Try again.',
    retry: { kind: 'same_request' },
  });
}

function refuse(
  reason:
    | 'notTurnHost'
    | 'turnEnded'
    | 'orgNotAllowed'
    | 'invalidFacts'
    | 'messageNotFound',
): never {
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: `core.chat.turn.orgMemory.${reason}`,
    message: 'The organization memory disclosure could not be recorded.',
    retry: { kind: 'never' },
  });
}

export function createOrgMemoryModule(options: {
  mainHosted: DaemonChatMainHosted | undefined;
  readCustody: ReadOrgMemoryCustody | undefined;
  getRepository: () => ChatStateV2Repository | undefined;
  requireWriter: () => void;
  now?: () => number;
}): RuntimeModule {
  const now = options.now ?? Date.now;
  return defineRuntimeModule({
    name: 'core.daemon.chat-org-memory',
    plane: 'core',
    definitions: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.turn.orgMemory.record':
          CORE_CHAT_TURN_ORG_MEMORY_INSTRUCTION_DEFINITIONS[
            'core.chat.turn.orgMemory.record'
          ],
      },
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.chat.turn.orgMemory.record': async (
          params,
          context,
        ): Promise<CoreChatTurnOrgMemoryRecordResult> => {
          const {
            projectId,
            worktreeId,
            chatId,
            userMessageId,
            searchId,
            facts,
          } = params;
          const scope = { projectId, worktreeId };
          const peer = context.lease?.leaseId;
          if (
            !peer ||
            context.caller.interfaceKind !== 'desktop' ||
            !context.caller.grants.includes(CORE_CHAT_INGEST_GRANT)
          )
            refuse('notTurnHost');
          options.requireWriter();
          const current = (): ReturnType<
            DaemonChatMainHosted['forDisclosure']
          > =>
            options.mainHosted?.forDisclosure(
              scope,
              chatId,
              userMessageId,
              peer,
            );
          const run = current();
          if (run === 'ended') refuse('turnEnded');
          if (!run) refuse('notTurnHost');
          const org = normalizeOrganizationExternalId(
            params.organizationExternalId,
          );
          if (!org) refuse('orgNotAllowed');
          if (
            !facts.length ||
            facts.some(
              (f) =>
                !f.factText.trim() ||
                f.factId?.trim() === '' ||
                f.sourceTurnIds.some((id) => !id.trim()),
            )
          )
            refuse('invalidFacts');
          const checkHost = (): void => {
            if (current() !== run || !run.writerRun.storageCurrent())
              refuse('turnEnded');
          };
          const authorize = async (): Promise<number> => {
            const read = options.readCustody;
            if (!read) refuse('orgNotAllowed');
            let auth: CloudAccountAuthorityRead;
            try {
              auth = await read();
            } catch {
              custodyUnavailable();
            }
            if (auth.kind === 'unavailable') custodyUnavailable();
            if (
              auth.kind !== 'ok' ||
              !auth.record ||
              auth.sessionExpired ||
              auth.credentialRefused ||
              auth.policyUnavailable ||
              (context.metadata.expectedCloudAccountId !== undefined &&
                context.metadata.expectedCloudAccountId !==
                  auth.record.accountId) ||
              !isOrgMemoryAllowedForRecord(auth.record, org)
            )
              refuse('orgNotAllowed');
            return auth.credentialGeneration;
          };
          const generation = await authorize();
          checkHost();
          context.markDispatched?.();
          const write = run.writerRun.ordered(
            async (): Promise<CoreChatTurnOrgMemoryRecordResult> => {
              checkHost();
              const repository = options.getRepository();
              if (!repository) refuse('turnEnded');
              const mutationId = orgMemoryDisclosureMutationId(
                chatId,
                userMessageId,
              );
              const result = await repository.transactWith(
                scope,
                (state, _revision, tx) => {
                  const attempt = tx.turnLaunchAttempts?.forMessage(
                    chatId,
                    userMessageId,
                  );
                  if (
                    attempt?.state !== 'accepted' ||
                    attempt.claim?.host !== 'electron_main' ||
                    attempt.claim.turnRunId !== run.turnRunId
                  )
                    refuse('turnEnded');
                  const tab = state.tabsFile.tabs.find(
                    (t) => t.id === chatId && t.kind !== 'file',
                  );
                  if (
                    !tab ||
                    tx.hasRemovedMessage(userMessageId, chatId) ||
                    !tab.messages.some(
                      (m) => m.id === userMessageId && m.role === 'user',
                    )
                  )
                    refuse('messageNotFound');
                  if (tab.turnEnds?.[userMessageId]) refuse('turnEnded');
                  if (
                    tab.readOnly ||
                    Object.prototype.hasOwnProperty.call(
                      tab.memoryByMessageId ?? {},
                      userMessageId,
                    )
                  )
                    return [];
                  const { memoryByMessageId } = applyOrgMemoryDisclosure(
                    tab,
                    userMessageId,
                    org,
                    searchId,
                    facts,
                    now(),
                  );
                  if (
                    memoryByMessageId?.[userMessageId]?.facts.length !==
                    facts.length
                  )
                    refuse('invalidFacts');
                  return [
                    {
                      type: 'tab.metadata_patched',
                      tabId: chatId,
                      patch: { memoryByMessageId },
                    },
                  ];
                },
                {
                  mutationId,
                  source: 'provider',
                  chatIds: [chatId],
                  preparePublish: async (): Promise<void> => {
                    if ((await authorize()) !== generation)
                      refuse('orgNotAllowed');
                  },
                  beforePublish: checkHost,
                },
              );
              if (result.applied) return { outcome: 'applied' };
              const state = await repository.getState(scope, {
                chatIds: [chatId],
              });
              const tab = state.tabsFile.tabs.find(
                (t) => t.id === chatId && t.kind !== 'file',
              );
              if (
                !tab?.messages.some(
                  (m) => m.id === userMessageId && m.role === 'user',
                )
              )
                refuse('messageNotFound');
              return {
                outcome: Object.prototype.hasOwnProperty.call(
                  tab.memoryByMessageId ?? {},
                  userMessageId,
                )
                  ? 'duplicate'
                  : 'not-applied',
              };
            },
          );
          return write.catch((error: unknown) => {
            if (isTurnNotHeldError(error)) refuse('turnEnded');
            throw error;
          });
        },
      },
    },
  });
}
