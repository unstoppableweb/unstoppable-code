import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type {
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

export interface CloudChatDebugClientInfo {
  readonly environment: string | null;
  readonly build: string | null;
}

export interface CloudChatDebugField {
  readonly key: string;
  readonly label: string;
  readonly value: string | null;
  readonly availability: 'available' | 'unavailable' | 'not-applicable';
}

export interface CloudChatDebugInfo {
  readonly capturedAt: string;
  readonly sections: readonly {
    readonly key: string;
    readonly title: string;
    readonly fields: readonly CloudChatDebugField[];
  }[];
}

/** Only identifiers and runtime metadata are retained, never transcript bodies. */
export interface CloudChatDebugActivity {
  readonly activeTurnId?: string;
  readonly lastTurnId?: string;
  readonly latestClientRequestId?: string;
  readonly latestErrorCode?: string;
  readonly lastActivityAt?: string;
  readonly streamSettled?: boolean;
}

interface CloudChatDebugInput {
  readonly state: RemoteControlSessionShellState;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId?: string;
  readonly workspaces: readonly CloudWorkspaceSummary[];
  readonly createdChats: ReadonlyMap<string, CloudChatSummary>;
  readonly activityByChat: ReadonlyMap<string, CloudChatDebugActivity>;
  readonly activeChatIds: ReadonlySet<string>;
  readonly unknownChatIds: ReadonlySet<string>;
  readonly terminalStatusByChat: Readonly<
    Record<string, { readonly status: string }>
  >;
  readonly sharedChatsById?: Readonly<
    Record<
      string,
      {
        readonly owner: { readonly name: string };
        readonly workspace?: { readonly id: string; readonly name: string };
      }
    >
  >;
  readonly origin: string;
  readonly clientInfo?: CloudChatDebugClientInfo;
  readonly capturedAt: string;
}

function field(
  key: string,
  label: string,
  value: string | undefined | null,
  notApplicable = false,
): CloudChatDebugField {
  return {
    key,
    label,
    value: value ?? null,
    availability:
      value != null
        ? 'available'
        : notApplicable
          ? 'not-applicable'
          : 'unavailable',
  };
}

export function buildCloudChatDebugInfo(
  input: CloudChatDebugInput,
): CloudChatDebugInfo | null {
  const worktree = input.state.worktrees.find(
    (row) =>
      row.localId === input.worktreeLocalId &&
      row.workspaceLocalId === input.workspaceLocalId &&
      row.backend === 'cloud',
  );
  if (!worktree) return null;
  const summaries = input.state.chatSummaries.filter(
    (row) =>
      row.workspaceLocalId === input.workspaceLocalId &&
      row.worktreeLocalId === input.worktreeLocalId,
  );
  // A row can own several chat tabs. Never substitute its worktree id for a chat id.
  const summary =
    input.chatId !== undefined
      ? summaries.find((row) => row.chatId === input.chatId)
      : (summaries.find((row) => row.active) ?? summaries[0]);
  const provider =
    summary?.availableModels?.find((model) => model.id === summary.model)
      ?.provider ?? summary?.providerType;
  const workspace = input.workspaces.find(
    (row) => row.externalId === cloudExternalIdOf(input.workspaceLocalId),
  );
  const externalChatId = summary
    ? cloudExternalIdOf(summary.chatId)
    : undefined;
  const chat = externalChatId
    ? (input.createdChats.get(externalChatId) ??
      workspace?.chats.find((row) => row.externalId === externalChatId))
    : undefined;
  const messages = input.state.chatMessages.filter(
    (message) =>
      message.localChatId === summary?.chatId &&
      message.workspaceLocalId === input.workspaceLocalId &&
      message.worktreeLocalId === input.worktreeLocalId,
  );
  const lastTurn = messages.findLast((message) => message.sourceKey);
  const activity = summary
    ? input.activityByChat.get(summary.chatId)
    : undefined;
  const active = summary ? input.activeChatIds.has(summary.chatId) : false;
  const unknown = summary
    ? !active && input.unknownChatIds.has(summary.chatId)
    : true;
  const terminalStatus = externalChatId
    ? input.terminalStatusByChat[externalChatId]?.status
    : undefined;
  const shared = summary ? input.sharedChatsById?.[summary.chatId] : undefined;
  const status =
    terminalStatus ?? (unknown ? undefined : active ? 'Active' : 'Idle');
  return {
    capturedAt: input.capturedAt,
    sections: [
      {
        key: 'identity',
        title: 'Identity',
        fields: [
          field('localChatId', 'Local chat ID', summary?.chatId),
          field('externalChatId', 'External chat ID', externalChatId),
          field('localWorkspaceId', 'Local project ID', input.workspaceLocalId),
          field(
            'externalWorkspaceId',
            'External project ID',
            cloudExternalIdOf(input.workspaceLocalId),
          ),
          field('localWorktreeId', 'Worktree ID', input.worktreeLocalId),
          ...(shared
            ? [
                field('sharedBy', 'Shared by', shared.owner.name),
                field('sharedProject', 'Owner project', shared.workspace?.name),
              ]
            : []),
        ],
      },
      {
        key: 'session',
        title: 'Session',
        fields: [
          field(
            'coreAgentSessionId',
            'Core session ID',
            chat?.coreAgentSessionId,
          ),
          field(
            'activeTurnId',
            unknown ? 'Last observed active turn ID' : 'Active turn ID',
            active || unknown ? activity?.activeTurnId : undefined,
            !active && !unknown,
          ),
          field(
            'lastTurnId',
            'Last observed turn ID',
            activity?.lastTurnId ?? lastTurn?.sourceKey,
          ),
          field(
            'latestClientRequestId',
            'Latest client request ID',
            activity?.latestClientRequestId,
          ),
          field('provider', 'Provider', provider),
          field('model', 'Model', summary?.model),
          field('reasoningLevel', 'Reasoning level', summary?.thinkingLevel),
          field(
            'executionHarness',
            'Execution harness',
            summary?.executionHarness,
          ),
          field('status', 'Observed status', status),
          field(
            'lastActivityAt',
            'Last observed activity',
            activity?.lastActivityAt ?? summary?.lastMessageAt,
          ),
          field(
            'latestErrorCode',
            'Latest observed error code',
            activity?.latestErrorCode,
          ),
        ],
      },
      {
        key: 'runtime',
        title: 'Runtime',
        fields: [
          field('sandboxId', 'Project sandbox ID', workspace?.coreSandboxId),
          field('vmId', 'VM ID', undefined),
        ],
      },
      {
        key: 'client',
        title: 'Client',
        fields: [
          field('origin', 'Site', input.origin),
          field('environment', 'Environment', input.clientInfo?.environment),
          field('build', 'Build', input.clientInfo?.build),
        ],
      },
    ],
  };
}

export function formatCloudChatDebugInfo(info: CloudChatDebugInfo): string {
  const unavailableFields: string[] = [];
  const notApplicableFields: string[] = [];
  const sections = Object.fromEntries(
    info.sections.map((section) => [
      section.key,
      Object.fromEntries(
        section.fields.map((entry) => {
          if (entry.availability === 'unavailable')
            unavailableFields.push(`${section.key}.${entry.key}`);
          if (entry.availability === 'not-applicable')
            notApplicableFields.push(`${section.key}.${entry.key}`);
          return [entry.key, entry.value];
        }),
      ),
    ]),
  );
  return JSON.stringify(
    {
      capturedAt: info.capturedAt,
      ...sections,
      unavailableFields,
      notApplicableFields,
    },
    null,
    2,
  );
}
