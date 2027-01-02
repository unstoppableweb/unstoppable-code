import { CanopyOperationError } from '@canopy/core-runtime';
import { readLedgerContainerLiveChats } from '@canopy/core-runtime/node/ledger/actor-directory';
import { LedgerCallerBindingRegistry } from '@canopy/core-runtime/node/ledger/caller-bindings';
import { resolveLedgerContainerCreatedAt } from '@canopy/core-runtime/node/ledger/scope-bindings';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  buildAssignedLedgerEntriesPrompt,
  buildLedgerPlanModeInstruction,
  buildLedgerToolPrompt,
} from '@canopy/execution-engine/lib/ledger-tools/prompt';
import type { CanopyToolScriptWorkspace } from '@canopy/execution-engine/node/canopy-tools/script-output';
import type { CanopyToolCallerHost } from '@canopy/execution-engine/node/canopy-tools/session-operations';
import {
  LedgerChatToolsSession,
  type LedgerDelegateCaller,
  type LedgerChatSettings,
  type LedgerChatTarget,
  type LedgerToolsDispatcher,
  type LedgerToolsHost,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import {
  LEDGER_GRANTS,
  LEDGER_HOST_GRANT,
  type CanopyCallerDescriptor,
  type LEDGER_INSTRUCTION_DEFINITIONS,
  type LEDGER_QUERY_DEFINITIONS,
  type LedgerContainer,
} from '@canopy/protocol/canopy-core';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import { join } from 'node:path';
import {
  limitedToolOperations,
  type OperationRow,
} from './canopy-tool-operations';
import type { DaemonTurnToolPorts } from './canopy-turn-tools';
import { createDaemonLedgerLocalReads } from './ledger-local-reads';

const LEDGER_ROW: OperationRow = {
  'core.ledger.entries.search': [LEDGER_GRANTS.read],
  'core.ledger.entry.get': [LEDGER_GRANTS.read],
  'core.ledger.owners.list': [LEDGER_GRANTS.read],
  'core.ledger.workSummary.get': [LEDGER_GRANTS.read],
  'core.ledger.entry.add': [LEDGER_GRANTS.write],
  'core.ledger.entry.update': [LEDGER_GRANTS.write],
};

export interface DaemonLedgerSessionRequest {
  readonly target: LedgerChatTarget;
  readonly harness?: 'claude' | 'codex' | 'antigravity' | 'cursor' | 'opencode';
  readonly container: LedgerContainer;
  readonly workspaceType: ReturnType<LedgerToolsHost['workspaceType']>;
  readonly prompt: Omit<
    NonNullable<Parameters<typeof buildLedgerToolPrompt>[1]>,
    'delegate' | 'pipelineAgent'
  >;
  readonly readSettings: () => LedgerChatSettings;
  readonly delegate?: LedgerDelegateCaller;
}

export const ledgerPlanModeInstructions = (
  harness: 'claude' | 'codex',
  toolNames: NonNullable<DaemonLedgerSessionRequest['prompt']['toolNames']>,
): string => buildLedgerPlanModeInstruction(harness, toolNames);

export type DaemonLedgerSessions = (
  request: DaemonLedgerSessionRequest,
) => Promise<LedgerChatToolsSession | null>;

export function createDaemonLedgerSessions(
  ports: Pick<DaemonTurnToolPorts, 'dataRoot' | 'dispatcher' | 'ledger'>,
  caller: CanopyToolCallerHost,
): DaemonLedgerSessions {
  const { dataRoot, dispatcher } = ports;
  const ledgerReads = createDaemonLedgerLocalReads({ dataRoot });
  const bindings = new LedgerCallerBindingRegistry();
  const asBoundCaller = <
    Options extends { caller: CanopyCallerDescriptor; metadata?: object },
  >(
    options: Options,
  ): Options => {
    const binding = bindings.resolve(options.caller.principalId);
    if (binding === undefined) return options;
    const { interfaceKind, authorityId, grants } = options.caller;
    return {
      ...options,
      caller: { ...options.caller, grants: [...grants, LEDGER_HOST_GRANT] },
      metadata: {
        ...options.metadata,
        ledgerCallerBinding: JSON.stringify({
          binding,
          interfaceKind,
          authorityId,
        }),
      },
    };
  };
  const daemonLedger: () => LedgerToolsDispatcher = dispatcher;
  const ledgerTarget: LedgerToolsDispatcher = {
    query: (name, params, options) =>
      daemonLedger().query(name, params, asBoundCaller(options)),
    instruction: (name, params, options) =>
      daemonLedger().instruction(name, params, asBoundCaller(options)),
  };
  const ledgerOperations: LedgerToolsDispatcher = limitedToolOperations<
    typeof LEDGER_QUERY_DEFINITIONS,
    typeof LEDGER_INSTRUCTION_DEFINITIONS
  >(LEDGER_ROW, () => ledgerTarget);

  const containerCreatedAt = (
    container: LedgerContainer,
  ): Promise<string | null> =>
    resolveLedgerContainerCreatedAt(container, {
      worktreeCreatedAt: ledgerReads.worktreeCreatedAt,
      workEntryCreatedAt: async (workspaceId, entryId) =>
        (await ledgerReads.workEntries(workspaceId)).entries.find(
          ({ id }) => id === entryId,
        )?.createdAt ?? null,
    });

  return async ({
    target,
    harness = 'claude',
    container,
    workspaceType,
    prompt,
    readSettings,
    delegate,
  }) => {
    if (
      !ports.ledger.isFlagEnabled() ||
      !(await ports.ledger.isRecordingEnabled())
    )
      return null;
    const createdAt = await containerCreatedAt(container);
    if (createdAt === null) return null;
    const host: LedgerToolsHost = {
      onUnexpectedError: (error) =>
        ports.ledger.onUnexpectedError?.(
          error instanceof Error ? error.name : 'error',
        ),
      dispatcher: () => ledgerOperations,
      agentDispatcher: (operations) => operations,
      caller: (bindingId) => ({
        principalId: bindingId,
        clientInstanceId: caller.clientInstanceId,
        authorityId: caller.authorityId,
        interfaceKind: 'daemon',
        grants: [LEDGER_GRANTS.read, LEDGER_GRANTS.write],
      }),
      systemPrompt: () =>
        buildLedgerToolPrompt(harness, {
          ...prompt,
          ...(delegate && { delegate: true, planModeException: false }),
        }),
      registry: () => bindings,
      isFlagEnabled: ports.ledger.isFlagEnabled,
      isRecordingEnabled: ports.ledger.isRecordingEnabled,
      workspaceType: () => workspaceType,
      containerCreatedAt,
      chatTitle: async (of, id) =>
        (await readLedgerContainerLiveChats(of)).find(
          (live) => live.chatId === id,
        )?.title ?? null,
      databaseMayExist: ports.ledger.databaseMayExist,
    };
    return new LedgerChatToolsSession({
      target,
      scope: { container, containerCreatedAt: createdAt },
      harness,
      ...(prompt.toolNames && { toolNames: prompt.toolNames }),
      readSettings,
      ...(delegate && { delegate }),
      host,
    });
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function workspaceTypeOf(
  document: Readonly<Record<string, unknown>>,
): NonNullable<CanopyToolScriptWorkspace['type']> {
  const { type } = document;
  if (type === 'single-repo' || type === 'multi-repo' || type === 'cowork')
    return type;
  return typeof document.repoPath === 'string' ? 'single-repo' : 'multi-repo';
}

function workspaceReposOf(
  document: Readonly<Record<string, unknown>>,
): { id: string; name: string }[] {
  return (Array.isArray(document.repos) ? document.repos : []).flatMap(
    (repo: unknown) =>
      isRecord(repo) && typeof repo.id === 'string'
        ? [
            {
              id: repo.id,
              name: typeof repo.name === 'string' ? repo.name : repo.id,
            },
          ]
        : [],
  );
}

export interface DaemonWorkspaceRead {
  readonly type: CanopyToolScriptWorkspace['type'];
  readonly repos: { id: string; name: string }[];
}

export function createDaemonWorkspaceReader(
  dataRoot: string,
): (projectId: string) => Promise<DaemonWorkspaceRead> {
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  return async (projectId) => {
    const read = await manifests.read(projectId);
    if (read.authority === 'unreadable')
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: "The project's settings can't be read.",
          retry: { kind: 'never' },
        },
        read.error,
      );
    return read.authority === 'absent'
      ? { type: null, repos: [] }
      : {
          type: workspaceTypeOf(read.document),
          repos: workspaceReposOf(read.document),
        };
  };
}

export type DaemonChatLedger = LedgerChatToolsSession & {
  assignedPrompt(entryIds: readonly string[]): Promise<string>;
};

export interface DaemonChatLedgers {
  open(request: {
    readonly chat: Pick<
      LedgerChatTarget,
      'projectId' | 'worktreeId' | 'chatId'
    > & { readonly cwdRootId: string };
    readonly harness: NonNullable<DaemonLedgerSessionRequest['harness']>;
    readonly readSettings: () => LedgerChatSettings;
    readonly delegate?: LedgerDelegateCaller;
  }): Promise<DaemonChatLedger | null>;
}

export function createDaemonChatLedgers(
  ports: Pick<DaemonTurnToolPorts, 'dataRoot' | 'dispatcher' | 'ledger'>,
  caller: CanopyToolCallerHost,
  readWorkspace = createDaemonWorkspaceReader(ports.dataRoot),
): DaemonChatLedgers {
  const openSession = createDaemonLedgerSessions(ports, caller);
  return {
    open: async ({ chat, harness, readSettings, delegate }) => {
      const { cwdRootId, ...target } = chat;
      const { projectId, worktreeId } = target;
      const { type, repos } = await readWorkspace(projectId);
      if (type === null) return null;
      if (
        type === 'multi-repo' &&
        cwdRootId !== WORKSPACE_ROOT_REPO_ID &&
        !repos.some(({ id }) => id === cwdRootId)
      )
        return null;
      const container: LedgerContainer =
        type === 'cowork'
          ? {
              kind: 'cowork_entry',
              workspaceId: projectId,
              entryId: worktreeId,
            }
          : { kind: 'code_worktree', workspaceId: projectId, worktreeId };
      const referenceRootId = {
        cowork: COWORK_WORKSPACE_FILE_ROOT_ID,
        'multi-repo': cwdRootId,
        'single-repo': projectId,
      }[type];
      const session = await openSession({
        target: { ...target, assistantMode: 'default' },
        harness,
        container,
        workspaceType: type,
        prompt: { referenceRootId },
        readSettings,
        ...(delegate && { delegate }),
      });
      return (
        session &&
        Object.assign(session, {
          assignedPrompt: async (
            entryIds: readonly string[],
          ): Promise<string> => {
            const entries =
              entryIds.length === 0
                ? []
                : await session.delegationFeed
                    ?.readAssignedEntries(entryIds)
                    .catch(() => []);
            return entries?.length
              ? buildAssignedLedgerEntriesPrompt(harness, entries)
              : '';
          },
        })
      );
    },
  };
}
