import { join } from 'node:path';
import type { RecordedWorkOwnership } from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  isReadFailure,
  readConfinedFileUtf8,
  readWorkspaceConfigDetailedFromDataRoot,
  resolveShareRunWorkOwnerFromDataRoot,
  type PersonalOrgLinkResolver,
} from './telemetry-sync/data-root-readers';

const CONTEXT_FILE = 'workspace-context.json';
const CONTEXT_FILE_MAX_BYTES = 1024 * 1024;
const LINK_UNKNOWN: PersonalOrgLinkResolver = () => Promise.resolve('unknown');

export interface DaemonWorkOwnershipOptions {
  readonly dataRoot: string;
  readonly workspaceContext: () =>
    | Pick<DaemonWorkspaceContextStore, 'hold'>
    | undefined;
  readonly resolvePersonalOrgLink?: PersonalOrgLinkResolver;
}

async function noOrganizationEverSelected(dataRoot: string): Promise<boolean> {
  let text: string;
  try {
    text = await readConfinedFileUtf8(
      dataRoot,
      join(dataRoot, CONTEXT_FILE),
      CONTEXT_FILE_MAX_BYTES,
    );
  } catch (error) {
    if (isReadFailure(error)) throw error;
    return isRecord(error) && error.code === 'ENOENT';
  }
  const file: unknown = JSON.parse(text);
  if (!isRecord(file) || file.version !== 1 || !isRecord(file.byAccount))
    return false;
  return Object.values(file.byAccount).every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.context === 'string' &&
      parseWorkspaceContext(entry.context)?.kind === 'personal',
  );
}

type SelectionOptions = Pick<
  DaemonWorkOwnershipOptions,
  'dataRoot' | 'workspaceContext'
>;

export async function selectedContext(
  options: SelectionOptions,
): Promise<WorkspaceContext | null> {
  return (await readSelection(options)).context ?? null;
}

async function readSelection(options: SelectionOptions): Promise<{
  context: WorkspaceContext | null | undefined;
  version?: string;
}> {
  const held = await options.workspaceContext()?.hold((current) =>
    Promise.resolve({
      version: JSON.stringify([
        current.instanceId,
        current.snapshot.accountEpoch,
        current.snapshot.revision,
      ]),
      unavailable: current.accountUnavailable,
      receivedSync: current.snapshot.accountEpoch > 0,
      confirmed:
        current.accountId !== null || current.accountUnavailable === false,
      context: current.snapshot.context,
    }),
  );
  if (!held) return { context: null };
  const { version } = held;
  if (held.unavailable) return { context: undefined, version };
  if (held.confirmed || held.context.kind === 'organization')
    return { context: held.context, version };
  if (await noOrganizationEverSelected(options.dataRoot))
    return { context: PERSONAL_WORKSPACE_CONTEXT, version };
  return { context: held.receivedSync ? undefined : null, version };
}

export async function readSteerOwnerRevision(
  dataRoot: string,
  store: Pick<DaemonWorkspaceContextStore, 'hold'> | undefined,
  workspaceId: string,
): Promise<string | undefined> {
  let unreadable = false;
  const manifest = await readWorkspaceConfigDetailedFromDataRoot(
    dataRoot,
    workspaceId,
    () => {
      unreadable = true;
    },
  );
  if (
    unreadable ||
    manifest.authority !== 'ok' ||
    manifest.ownerMalformed ||
    manifest.owner ||
    !manifest.type
  )
    return undefined;
  return store?.hold(({ instanceId, snapshot }) =>
    Promise.resolve(
      JSON.stringify([
        manifest.type,
        instanceId,
        snapshot.accountEpoch,
        snapshot.revision,
        snapshot.context,
      ]),
    ),
  );
}

interface TurnWorkOwnerOptions {
  readonly dataRoot: string;
  readonly workspaceContext: DaemonWorkOwnershipOptions['workspaceContext'];
  readonly personalOrgLink: () => PersonalOrgLinkResolver | undefined;
}

type TurnWorkOwnerReader = (chat: {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly executionContext?: string | null;
}) => Promise<WorkOwner | undefined>;

const turnContext = (
  options: TurnWorkOwnerOptions,
  { executionContext }: Parameters<TurnWorkOwnerReader>[0],
): Promise<WorkspaceContext | null> =>
  executionContext == null
    ? selectedContext(options)
    : Promise.resolve(parseWorkspaceContext(executionContext));

function projectOwner(
  options: TurnWorkOwnerOptions,
  { scope }: Parameters<TurnWorkOwnerReader>[0],
  context: WorkspaceContext | null,
): ReturnType<typeof resolveShareRunWorkOwnerFromDataRoot> {
  const link = options.personalOrgLink();
  return resolveShareRunWorkOwnerFromDataRoot(options.dataRoot, scope, {
    selectedOrganizationId:
      context === null
        ? 'unknown'
        : context.kind === 'organization'
          ? context.organizationId
          : null,
    resolvePersonalOrgLink: context === null || !link ? LINK_UNKNOWN : link,
  });
}

export function createDaemonTurnPayer(
  options: TurnWorkOwnerOptions,
): TurnWorkOwnerReader {
  return async (chat) => {
    const owner = await projectOwner(
      options,
      chat,
      await turnContext(options, chat),
    );
    if (owner.kind === 'organization') return owner;
    return owner.kind === 'none' ? { kind: 'personal' } : undefined;
  };
}

export function createDaemonTurnWorkOwner(
  options: TurnWorkOwnerOptions,
): TurnWorkOwnerReader {
  return async (chat) => {
    const context = await turnContext(options, chat);
    if (chat.scope.projectId === PIPELINE_EDITOR_PROJECT_ID)
      return context ?? undefined;
    const owner = await projectOwner(options, chat, context);
    if (owner.kind === 'organization') return owner;
    return owner.kind === 'none'
      ? { kind: 'personal' }
      : (context ?? undefined);
  };
}

export function createDaemonWorkOwnershipReader(
  options: DaemonWorkOwnershipOptions,
): (workspaceId: string) => Promise<RecordedWorkOwnership> {
  return async (workspaceId) => {
    if (
      isBotProjectId(workspaceId) ||
      workspaceId === PIPELINE_EDITOR_PROJECT_ID
    )
      return { kind: 'unknown' };
    let unreadable = false;
    const failed = (): void => {
      unreadable = true;
    };
    let contextUnread = false;
    const { context, version } = await readSelection(options).catch(
      (error: unknown) => {
        contextUnread = isReadFailure(error);
        return { context: null, version: undefined };
      },
    );
    const link = options.resolvePersonalOrgLink;
    let selectionUsed = false;
    const owner = await resolveShareRunWorkOwnerFromDataRoot(
      options.dataRoot,
      { projectId: workspaceId, worktreeId: '' },
      context == null
        ? {
            selectedOrganizationId: 'unknown',
            resolvePersonalOrgLink: (
              ...asked
            ): ReturnType<PersonalOrgLinkResolver> => {
              if (contextUnread || context === undefined) failed();
              return LINK_UNKNOWN(...asked);
            },
            onReadFailure: failed,
          }
        : {
            onSelectionUsed: (): void => {
              selectionUsed = true;
            },
            selectedOrganizationId:
              context.kind === 'organization' ? context.organizationId : null,
            ...(link && { resolvePersonalOrgLink: link }),
            onReadFailure: failed,
          },
    );
    if (unreadable) return { kind: 'unknown', unreadable: true };
    if (context && selectionUsed) {
      let current: WorkspaceContext | null | undefined;
      try {
        const latest = await readSelection(options);
        if (version !== latest.version)
          return { kind: 'unknown', unreadable: true };
        current = latest.context;
      } catch (error) {
        return isReadFailure(error)
          ? { kind: 'unknown', unreadable: true }
          : { kind: 'unknown' };
      }
      if (current === undefined) return { kind: 'unknown', unreadable: true };
      if (!current) return { kind: 'unknown' };
      if (!isSameWorkspaceContext(context, current))
        return { kind: 'unknown', unreadable: true };
    }
    return owner.kind === 'none' ? { kind: 'personal' } : owner;
  };
}
