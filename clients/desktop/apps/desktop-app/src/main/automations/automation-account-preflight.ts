import {
  accountMcpConnectionForRef,
  accountMcpPinnedServerKey,
  chatSurfaceUsesGlobalPluginDefaults,
  legacyAccountMcpConnectionId,
  withoutAccountsPickedOverByAccount,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { BrowserWindow } from 'electron';
import {
  automationAccountProblemText,
  automationAccountProblems,
  choseOtherSignIn,
  workflowStepAccountProblems,
  type AutomationAccountProblem,
} from '@canopy/desktop-shared/lib/automation-accounts';
import type { McpServerRef } from '@canopy/protocol/mcp-servers';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { showOsNotification } from '../ipc/os-notifications';
import {
  MCP_SERVER_VIEW_READ_CONCURRENCY,
  isMcpServerReadRefusal,
  readMcpServerViewFromDaemon,
} from '../lib/daemon-mcp-server-route';
import { mapWithConcurrency } from '../lib/concurrency';
import { isSpaceNotificationDeliverable } from '../lib/space-notification-gate';
import {
  accountMcpConnectionsAvailable,
  loadAccountMcpRefConnections,
} from '../mcp/account-catalog';
import {
  readCachedCuratedMcpDesktopOnlyKeys,
  readCachedCuratedMcpServers,
} from '../mcp/curated-catalog';
import { listDetectedMcpServersForSelections } from '../plugins/mcp-inventory';

export class AutomationAccountUnavailableError extends Error {
  constructor(
    readonly problems: readonly AutomationAccountProblem[],
    subject: 'automation' | 'workflow' = 'automation',
  ) {
    super(
      [
        'This run stopped before sending anything.',
        ...problems.map((problem) =>
          automationAccountProblemText(problem, subject),
        ),
      ].join(' '),
    );
    this.name = 'AutomationAccountUnavailableError';
  }
}

export const AUTOMATION_ACCOUNTS_UNREADABLE_MESSAGE =
  "This run stopped before sending anything: the accounts it sends as couldn't be checked. It tries again at its next run.";

let ownerWindow: () => BrowserWindow | null = () => null;

export function setAutomationAccountNoticeWindow(
  getWindow: () => BrowserWindow | null,
): void {
  ownerWindow = getWindow;
}

export interface AutomationAccountRun {
  readonly automationName: string;
  readonly scope?: { readonly projectId: string; readonly worktreeId: string };
  readonly target?: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId?: string;
  };
}

const NEW_CHAT_ID = 'automation-new-chat';

async function withSessionLayers(
  local: ChatTabPluginSelections,
  target: NonNullable<AutomationAccountRun['target']>,
): Promise<ChatTabPluginSelections> {
  if (!chatSurfaceUsesGlobalPluginDefaults(target.projectId)) return local;
  const { resolveEffectiveChatPluginContext } =
    await import('../plugins/global-plugin-overlay');
  const { selections } = await resolveEffectiveChatPluginContext(
    local,
    {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId ?? NEW_CHAT_ID,
      accountResolution: 'unattended',
    },
    target.chatId !== undefined ? true : { inheritsProjectDefaults: true },
  );
  const legacy = (local.mcpServerRefs ?? []).filter(
    (ref) => legacyAccountMcpConnectionId(ref.serverId) !== undefined,
  );
  return legacy.length === 0
    ? selections
    : {
        ...selections,
        mcpServerRefs: [...(selections.mcpServerRefs ?? []), ...legacy],
      };
}

async function pluginCuratedKeys(
  selections: ChatTabPluginSelections,
): Promise<string[]> {
  const curatedPlugins = selections.pluginRefs.some(
    (ref) => ref.marketplaceId === CURATED_PLUGIN_MARKETPLACE_ID,
  );
  if (!curatedPlugins && selections.collectionIds.length === 0) return [];
  const { servers } = await listDetectedMcpServersForSelections(selections);
  return servers.flatMap((server) =>
    server.source === 'plugin' &&
    server.curatedKey !== undefined &&
    !choseOtherSignIn(server)
      ? [server.curatedKey]
      : [],
  );
}

function selectsAccountConnector(selections: ChatTabPluginSelections): boolean {
  return (
    (selections.mcpServerRefs?.length ?? 0) > 0 ||
    selections.pluginRefs.some(
      (ref) => ref.marketplaceId === CURATED_PLUGIN_MARKETPLACE_ID,
    ) ||
    selections.collectionIds.length > 0
  );
}

async function deviceServerCheck(
  refs: readonly McpServerRef[],
): Promise<(serverId: string) => boolean> {
  const batch = new AbortController();
  const deviceServerIds = new Set(
    (
      await mapWithConcurrency(
        Array.from(new Set(refs.map((ref) => ref.serverId))),
        MCP_SERVER_VIEW_READ_CONCURRENCY,
        async (id): Promise<string | null> => {
          if (batch.signal.aborted) return null;
          try {
            const read = await readMcpServerViewFromDaemon(id, {
              signal: batch.signal,
            });
            return read.kind === 'missing' ? null : id;
          } catch (error) {
            batch.abort();
            throw error;
          }
        },
      )
    ).filter((id): id is string => id !== null),
  );
  return (serverId) => deviceServerIds.has(serverId);
}

function noticeOwner(run: AutomationAccountRun, message: string): void {
  if (
    run.scope !== undefined &&
    !isSpaceNotificationDeliverable(run.scope, 'attention')
  )
    return;
  showOsNotification(
    {
      id: `automation-accounts:${run.automationName}`,
      title: `${run.automationName} didn't run`,
      body: message,
    },
    ownerWindow,
  );
}

export async function assertAutomationAccountsReady(
  rawSelections: ChatTabPluginSelections | undefined,
  run: AutomationAccountRun,
): Promise<void> {
  if (!accountMcpConnectionsAvailable()) return;
  if (!rawSelections && !run.target) return;
  const stored = normalizePluginSelections(rawSelections);
  const selections = run.target
    ? await withSessionLayers(stored, run.target)
    : stored;
  if (!selectsAccountConnector(selections)) return;
  const desktopOnlyKeys = await readCachedCuratedMcpDesktopOnlyKeys();
  const { resolveEffectivePluginSelectionRefs } =
    await import('../plugins/plugin-resolver');
  const effective = await resolveEffectivePluginSelectionRefs(
    selections,
    [],
    undefined,
    undefined,
    'unattended',
  );
  const unlessDeviceUnreadable = async <T>(read: Promise<T>): Promise<T> => {
    try {
      return await read;
    } catch (error) {
      if (!isMcpServerReadRefusal(error)) throw error;
      noticeOwner(run, AUTOMATION_ACCOUNTS_UNREADABLE_MESSAGE);
      throw new Error(AUTOMATION_ACCOUNTS_UNREADABLE_MESSAGE);
    }
  };
  const connections = await loadAccountMcpRefConnections();
  const legacyRefs = (selections.mcpServerRefs ?? []).filter(
    (ref) => legacyAccountMcpConnectionId(ref.serverId) !== undefined,
  );
  const pinnedKeys = new Set(
    legacyRefs.flatMap((ref) => {
      const key = ref.owner
        ? undefined
        : accountMcpPinnedServerKey(ref.serverId);
      return key ? [key] : [];
    }),
  );
  const directRefs = [
    ...effective.mcpServerRefs,
    ...legacyRefs.filter((ref) => {
      if (ref.owner || accountMcpPinnedServerKey(ref.serverId) !== undefined)
        return true;
      const key =
        connections === null
          ? undefined
          : accountMcpConnectionForRef(ref, connections)?.serverKey;
      return key === undefined || !pinnedKeys.has(key);
    }),
  ];
  const isDeviceServer = await unlessDeviceUnreadable(
    deviceServerCheck(directRefs),
  );
  if (connections === null) {
    if (
      !directRefs.some(
        (ref) =>
          !isDeviceServer(ref.serverId) && !desktopOnlyKeys.has(ref.serverId),
      )
    )
      return;
    noticeOwner(run, AUTOMATION_ACCOUNTS_UNREADABLE_MESSAGE);
    throw new Error(AUTOMATION_ACCOUNTS_UNREADABLE_MESSAGE);
  }
  const problems = automationAccountProblems({
    connections,
    directRefs,
    pluginCuratedKeys: await unlessDeviceUnreadable(
      pluginCuratedKeys({
        collectionIds: [],
        skillRefs: [],
        pluginRefs: effective.pluginRefs,
        ...(selections.mcpHttpAuthPreferences
          ? { mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences }
          : {}),
      }),
    ),
    isDeviceServer,
    desktopOnlyKeys,
    curatedConnectors: new Map(
      ((await readCachedCuratedMcpServers())?.servers ?? []).map(
        (server): [string, string] => [server.key, server.name],
      ),
    ),
  });
  if (problems.length === 0) return;
  const error = new AutomationAccountUnavailableError(problems);
  noticeOwner(run, error.message);
  throw error;
}

export async function assertWorkflowStepAccountsReady(
  stepSelections: ChatTabPluginSelections | undefined,
): Promise<void> {
  if (!accountMcpConnectionsAvailable() || !stepSelections) return;
  const collectionRefs =
    stepSelections.collectionIds.length === 0
      ? []
      : (
          await (
            await import('../plugins/plugin-resolver')
          ).resolveEffectivePluginSelectionRefs(
            {
              collectionIds: stepSelections.collectionIds,
              skillRefs: [],
              pluginRefs: [],
            },
            [],
            undefined,
            undefined,
            'unattended',
          )
        ).mcpServerRefs;
  if ((stepSelections.mcpServerRefs?.length ?? 0) + collectionRefs.length === 0)
    return;
  const connections = await loadAccountMcpRefConnections();
  if (connections === null) return;
  const directRefs = [
    ...(stepSelections.mcpServerRefs ?? []),
    ...(withoutAccountsPickedOverByAccount(
      {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: collectionRefs,
      },
      stepSelections,
      connections,
    )?.mcpServerRefs ?? []),
  ];
  const problems = workflowStepAccountProblems({
    connections,
    directRefs,
    isDeviceServer: await deviceServerCheck(directRefs),
    desktopOnlyKeys: await readCachedCuratedMcpDesktopOnlyKeys(),
  });
  if (problems.length > 0)
    throw new AutomationAccountUnavailableError(problems, 'workflow');
}
