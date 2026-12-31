import { randomUUID } from 'node:crypto';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import { normalizeAgentModelConfig } from '@canopy/protocol/agent-model-config';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import {
  isCodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/protocol/codex-speed';
import { normalizeRemoteUrl } from '@canopy/protocol/repository-remote-url';
import { z } from 'zod';
import { CoreAgentSharingPinnedPluginRefSchema } from '@canopy/protocol/canopy-core';
import { normalizeAgentArtifactCarryByTurn } from '@canopy/protocol/agent-artifacts';
import { isValidId, isWindowsDeviceName } from '../identifiers';
import type { RepositoryPort } from './host/repository';
import { detachInputDelivery } from './state/lib/chat-fork-projection';
import {
  type CopiedChatTab,
  stripPendingBind,
} from './state/lib/remote-turn-pending-bind';
import { isPersistedChatMessage } from './storage/persisted-chat-message-validation';
import { portableChatMessage } from './storage/portable-chat-filter';
import { normalizePluginSelectionTombstones } from '../workspace/plugin-selection-tombstones';
import { readSelectionRefOwner } from '@canopy/protocol/plugins';

export function safeSessionPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    path
      .split('/')
      .every(
        (part) =>
          /^[a-zA-Z0-9_.-]{1,255}$/.test(part) &&
          !part.endsWith('.') &&
          !isWindowsDeviceName(part.split('.')[0] ?? part),
      )
  );
}

export function sessionRemote(remote: string): string {
  const key = normalizeRemoteUrl(remote);
  if (!key || !/^[a-z0-9.-]+\/.+/i.test(key) || /[@?#\\\s]/.test(key))
    throw new Error('Invalid repository remote.');
  return 'remote:' + key;
}

const id = z.string().max(255).refine(isValidId);
const file = z.string().refine(safeSessionPath);
const name = z.string().min(1).max(1024);
const providerId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .refine((v) => !isWindowsDeviceName(v));
const repo = z.object({
  repoId: z.union([id, z.literal('__workspace_root__')]),
  identityKey: z.string().regex(/^remote:[^@?#\\\s]+$/),
  name,
  branchName: name,
  headSha: z.string().regex(/^[a-f0-9]{40,64}$/i),
  remoteUrl: z.string().max(4096).optional(),
  diffFile: file.regex(/^diffs\/[^/]+\.patch$/).optional(),
});
const manifest = z.object({
  version: z.literal(1),
  appVersion: name,
  exportedAt: name,
  source: z.object({
    projectId: id,
    worktreeId: id,
    chatId: id,
    workspaceName: name,
  }),
  workspaceType: z.enum(['single-repo', 'multi-repo', 'cowork']),
  tab: z.unknown(),
  repos: z.array(repo).max(100),
  inputAttachments: z
    .array(
      z.object({
        sourcePath: z.string().min(1).max(32768),
        file: file.regex(
          /^input-attachments\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9]{1,12})?$/,
        ),
      }),
    )
    .max(10000)
    .optional(),
  claudeSession: z
    .object({
      sessionId: providerId,
      file: file.regex(/^provider\/claude\/[^/]+\.jsonl$/),
    })
    .optional(),
  codexThread: z
    .object({
      threadId: providerId,
      files: z
        .array(file.regex(/^provider\/codex\/sessions\/.+\.jsonl$/))
        .min(1)
        .max(10000),
    })
    .optional(),
});

const portablePlugins = z.object({
  refs: z.array(CoreAgentSharingPinnedPluginRefSchema).max(256),
  unresolved: z.array(name).max(256),
  mcpServers: z.array(z.object({ name, catalogId: name.optional() })).max(256),
});
export type TransferTab = PersistedChatTab & {
  portablePluginSelections?: z.output<typeof portablePlugins>;
};
export type SessionManifest = Omit<z.output<typeof manifest>, 'tab'> & {
  tab: TransferTab;
};
export type SessionRepo = SessionManifest['repos'][number];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const harnesses = [
  'claude',
  'codex',
  'opencode',
  'copilot',
  'cursor',
  'antigravity',
];
const deliveryPaths = z.object({
  attachmentPaths: z.array(z.string().min(1).max(32768)).max(10000).optional(),
  attachmentPromptContexts: z
    .array(z.object({ attachmentPath: z.string().min(1).max(32768) }))
    .max(10000)
    .optional(),
  fileReferences: z
    .array(
      z.object({
        absolutePath: z.string().min(1).max(32768),
        displayPath: z.string().min(1).max(32768),
        repoName: z.string().optional(),
      }),
    )
    .max(10000)
    .optional(),
});

export type InferLegacyExecutionHarness =
  RepositoryPort['inferLegacyExecutionHarness'];

export function sessionHarness(
  tab: TransferTab,
  inferLegacyExecutionHarness: InferLegacyExecutionHarness,
): TransferTab['executionHarness'] {
  if (tab.executionHarness) return tab.executionHarness;
  const started = tab.messages.length > 0 || Boolean(tab.sdkSessionId);
  if (!started) return undefined;
  if (tab.model) {
    const inferred = inferLegacyExecutionHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted: true,
    });
    if (inferred) return inferred;
  }
  return tab.providerType === 'ollama' || !tab.providerType
    ? 'claude'
    : tab.providerType;
}

const TOMBSTONE_REFS = {
  skillRefs: ['sourceId', 'skillName'],
  pluginRefs: ['marketplaceId', 'pluginName'],
  mcpServerRefs: ['serverId', 'configId'],
} as const;
const text = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0;

function validTombstones(value: unknown): boolean {
  if (!record(value)) return false;
  const ids = value.collectionIds;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every(text)))
    return false;
  for (const [key, [first, second]] of Object.entries(TOMBSTONE_REFS)) {
    const refs = value[key];
    if (refs === undefined) continue;
    if (
      !Array.isArray(refs) ||
      !refs.every(
        (ref) =>
          record(ref) &&
          text(ref[first]) &&
          text(ref[second]) &&
          readSelectionRefOwner(ref).ok,
      )
    )
      return false;
  }
  return true;
}

function validTab(value: unknown): value is TransferTab {
  if (
    !record(value) ||
    !isValidId(value.id) ||
    (value.portablePluginSelections !== undefined &&
      !portablePlugins.safeParse(value.portablePluginSelections).success) ||
    typeof value.title !== 'string' ||
    value.title.length > 4096 ||
    typeof value.createdAt !== 'string' ||
    value.kind === 'file' ||
    value.interfaceMode === 'claude-code' ||
    value.interfaceMode === 'auto' ||
    (value.model !== undefined && typeof value.model !== 'string') ||
    (value.deferredToolsAllowed !== undefined &&
      typeof value.deferredToolsAllowed !== 'boolean') ||
    (value.disabledGlobalPluginSelections !== undefined &&
      !validTombstones(value.disabledGlobalPluginSelections)) ||
    (value.sdkSessionId !== undefined &&
      !providerId.safeParse(value.sdkSessionId).success) ||
    (value.globalInstructionsSnapshot !== undefined &&
      typeof value.globalInstructionsSnapshot !== 'string') ||
    !Array.isArray(value.messages) ||
    !value.messages.every(
      (m) => isPersistedChatMessage(m) && m.blocksRef === undefined,
    ) ||
    (value.inputDelivery !== undefined &&
      (!isInputLedger(value.inputDelivery) ||
        !value.inputDelivery.rows.every(
          (row) => deliveryPaths.safeParse(row.payload).success,
        ))) ||
    (value.providerType !== undefined &&
      value.providerType !== 'ollama' &&
      !(
        typeof value.providerType === 'string' &&
        harnesses.includes(value.providerType)
      )) ||
    (value.executionHarness !== undefined &&
      !(
        typeof value.executionHarness === 'string' &&
        harnesses.includes(value.executionHarness)
      ))
  )
    return false;
  if (
    value.thinkingLevel === 'persistent' ||
    (record(value.modelConfig) &&
      value.modelConfig.thinkingLevel === 'persistent')
  ) {
    if (
      !value.model ||
      (value.providerType !== undefined && value.providerType !== 'codex') ||
      (value.executionHarness !== undefined &&
        value.executionHarness !== 'codex')
    )
      return false;
  }
  return (
    value.thinkingLevel === undefined ||
    value.thinkingLevel === 'persistent' ||
    (typeof value.thinkingLevel === 'string' &&
      isThinkingLevel(value.thinkingLevel))
  );
}

export const SESSION_TRANSFER_FIELDS: Record<
  keyof TransferTab,
  'copied' | 'set' | 'dropped' | { readonly dropped: string }
> = {
  id: 'set',
  title: 'copied',
  customTitle: 'copied',
  automaticTitleState: 'copied',
  description: 'copied',
  createdAt: 'copied',
  messages: 'copied',
  inputDelivery: 'copied',
  remoteTurnLatch: 'copied',
  remoteTurnPendingBind: 'dropped',
  agentArtifactCarryByTurn: 'copied',
  usage: 'copied',
  agentUsage: 'copied',
  turnDiffs: 'copied',
  aiCreditsRouted: 'copied',
  subscriptionBillingOverride: 'copied',
  planMode: 'copied',
  model: 'copied',
  modelConfig: 'copied',
  retainedCodexSpeed: 'copied',
  codexFastModeEnabled: { dropped: 'modelConfig.speed carries its value.' },
  thinkingLevel: 'copied',
  providerType: 'copied',
  executionHarness: 'copied',
  pinned: 'copied',
  providerSwitchSeedPending: 'copied',
  deferredToolsAllowed: 'copied',
  disabledGlobalPluginSelections: 'copied',
  selectedRepoId: 'copied',
  sdkSessionId: 'set',
  globalInstructionsSnapshot: 'set',
  claudeForkSessionOnNextSend: 'set',
  codexReconstructionSeedId: 'set',
  portablePluginSelections: 'set',
  pluginSelections: 'set',

  memoryByMessageId: {
    dropped:
      "A deliberate difference from Electron main, which exported it. The facts are the organization's data, and an export belongs to one person. The copy only loses the 'memory used' details on older messages.",
  },

  executionContext: 'dropped',
  approvalMode: 'dropped',
  sessionApprovalRules: 'dropped',
  mcpActivation: 'dropped',
  claudeConnectorAvailability: 'dropped',
  billingExplicitlyChosen: 'dropped',
  aiCreditsRouting: 'dropped',
  aiCreditsNoBillingSource: 'dropped',
  aiCreditsRefusedInputs: 'dropped',
  llmProviderUsageLimitBanner: 'dropped',
  dismissedLlmProviderUsageLimitBannerKey: 'dropped',
  claudeUsageLimitBanner: 'dropped',
  dismissedClaudeUsageLimitBannerKey: 'dropped',

  lastAcceptedUserMessageId: 'dropped',
  unacceptedTurnEnds: 'dropped',
  turnEnds: 'dropped',
  rootTurnInputIds: 'dropped',
  reducedRootTerminalTurnIds: 'dropped',
  interruptedTurns: 'dropped',
  terminalPlanDeliveries: 'dropped',
  pendingClaudeTerminalWatcherMessages: 'dropped',
  interfaceMode: 'dropped',
  claudeTerminal: 'dropped',
  hookTerminalPrompt: 'dropped',

  transcript: 'dropped',
  transcriptLoaded: 'dropped',
  transcriptWindow: 'dropped',
  capturedHarness: 'dropped',

  providerSessions: 'dropped',
  guessedSdkSessionId: 'dropped',
  staleSessionDetected: 'dropped',

  pendingPlanExit: 'dropped',
  pendingPlanExitRequestId: 'dropped',
  planReviewAdmissionId: 'dropped',
  trackedPlanImplementation: 'dropped',
  trackedPlanId: 'dropped',
  trackedPlanSource: 'dropped',
  trackedPlanReviewStatus: 'dropped',
  pendingSystemInstructions: 'dropped',
  hasOutstandingProposal: 'dropped',
  latestRevisionNumber: 'dropped',
  proposalMode: 'dropped',

  modelSelectionMode: 'dropped',
  autoRoutedModels: 'dropped',
  modelExplicitlyChosen: 'dropped',
  thinkingLevelExplicit: 'dropped',
  defaultStampModel: 'dropped',
  executionHarnessExplicitlyChosen: 'dropped',
  inheritedPluginDefaultsVersion: 'dropped',

  kind: 'dropped',
  filePath: 'dropped',
  fileViewMode: 'dropped',
  fileDiffContext: 'dropped',
  role: 'dropped',
  adhocMigrationSource: 'dropped',
  forkedFrom: 'dropped',
  sharedRun: 'dropped',
  readOnly: 'dropped',
  importedFrom: 'dropped',

  autoArchive: 'dropped',
  autoArchiveTurnId: 'dropped',
  newChatStartedWatcherPending: 'dropped',
  newChatStartedWatcherFiredAt: 'dropped',
  pendingRevertAttachmentPath: 'dropped',
  scheduledSendDraft: 'dropped',
  discovery: 'dropped',
  turnFeedback: 'dropped',
  attentionDismissedAt: 'dropped',
  unread: 'dropped',
  unreadMarkedManually: 'dropped',
  markerRevision: 'dropped',
};

function portableModelConfig(tab: TransferTab): TransferTab['modelConfig'] {
  const speed = readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled);
  return normalizeAgentModelConfig(
    speed === undefined
      ? tab.modelConfig
      : withCodexSpeed(tab.modelConfig, speed),
    'chat',
  );
}

export function portableSessionTab(
  tab: TransferTab,
  scope: { projectId: string; worktreeId: string; chatId: string },
): TransferTab & CopiedChatTab {
  if (!validTab(tab)) throw new Error('Invalid session tab.');
  const modelConfig = portableModelConfig(tab);
  const userIds = new Set(
    tab.messages.filter((m) => m.role === 'user').map((m) => m.id),
  );
  const disabledGlobalPluginSelections = normalizePluginSelectionTombstones(
    tab.disabledGlobalPluginSelections,
  );
  const carry = normalizeAgentArtifactCarryByTurn(
    tab.agentArtifactCarryByTurn,
    userIds,
  );
  const copied: TransferTab & CopiedChatTab = stripPendingBind({
    ...(carry && { agentArtifactCarryByTurn: carry }),
    ...(record(tab.usage) && { usage: tab.usage }),
    ...(record(tab.agentUsage) && { agentUsage: tab.agentUsage }),
    ...(record(tab.turnDiffs) && { turnDiffs: tab.turnDiffs }),
    ...(typeof tab.aiCreditsRouted === 'boolean' && {
      aiCreditsRouted: tab.aiCreditsRouted,
    }),
    ...(typeof tab.subscriptionBillingOverride === 'boolean' && {
      subscriptionBillingOverride: tab.subscriptionBillingOverride,
    }),
    id: scope.chatId,
    title: tab.title,
    createdAt: tab.createdAt,
    messages: tab.messages.map(portableChatMessage),
    ...(typeof tab.customTitle === 'string' && {
      customTitle: tab.customTitle,
    }),
    ...((tab.automaticTitleState === 'pending' ||
      tab.automaticTitleState === 'closed') && {
      automaticTitleState: tab.automaticTitleState,
    }),
    ...(typeof tab.description === 'string' && {
      description: tab.description,
    }),
    ...(typeof tab.planMode === 'boolean' && { planMode: tab.planMode }),
    ...(typeof tab.model === 'string' && { model: tab.model }),
    ...(modelConfig && { modelConfig }),
    ...(isCodexSpeed(tab.retainedCodexSpeed) && {
      retainedCodexSpeed: tab.retainedCodexSpeed,
    }),
    ...(tab.thinkingLevel && { thinkingLevel: tab.thinkingLevel }),
    ...(tab.providerType && { providerType: tab.providerType }),
    ...(tab.executionHarness && { executionHarness: tab.executionHarness }),
    ...(typeof tab.remoteTurnLatch === 'string' && {
      remoteTurnLatch: tab.remoteTurnLatch,
    }),
    ...(tab.pinned === true && { pinned: true }),
    ...(tab.providerSwitchSeedPending === true && {
      providerSwitchSeedPending: true,
    }),
    ...(typeof tab.deferredToolsAllowed === 'boolean' && {
      deferredToolsAllowed: tab.deferredToolsAllowed,
    }),
    ...(disabledGlobalPluginSelections && { disabledGlobalPluginSelections }),
    ...(typeof tab.selectedRepoId === 'string' && {
      selectedRepoId: tab.selectedRepoId,
    }),
    ...(Reflect.get(tab, 'suppressWorkspaceMemory') === true && {
      suppressWorkspaceMemory: true,
    }),
  });
  if (isInputLedger(tab.inputDelivery)) {
    const rows = tab.inputDelivery.rows
      .filter(
        (row) =>
          !Reflect.has(row, 'agentWindowBinding') &&
          !Reflect.has(row.payload, 'agentWindowBinding'),
      )
      .map((row) => {
        const payload = { ...row.payload };
        delete payload.globalInstructionsSnapshot;
        return { ...row, payload, settingsKey: '' };
      });
    copied.inputDelivery = detachInputDelivery(
      { ...tab, inputDelivery: { ...tab.inputDelivery, rows } },
      scope,
      randomUUID,
    );
  }
  return copied;
}

export function readSessionManifest(
  raw: string,
  files: ReadonlyMap<string, Buffer>,
  inferLegacyExecutionHarness: InferLegacyExecutionHarness,
): SessionManifest {
  const parsed = manifest.parse(JSON.parse(raw));
  const { tab, repos, workspaceType, claudeSession, codexThread } = parsed;
  if (
    !validTab(tab) ||
    tab.id !== parsed.source.chatId ||
    (workspaceType === 'cowork') !== (repos.length === 0) ||
    new Set(repos.map((r) => r.identityKey)).size !== repos.length ||
    new Set(repos.map((r) => r.repoId)).size !== repos.length ||
    (claudeSession &&
      (codexThread ||
        tab.sdkSessionId !== claudeSession.sessionId ||
        sessionHarness(tab, inferLegacyExecutionHarness) !== 'claude' ||
        claudeSession.file !==
          'provider/claude/' + claudeSession.sessionId + '.jsonl')) ||
    (codexThread &&
      (tab.sdkSessionId !== codexThread.threadId ||
        sessionHarness(tab, inferLegacyExecutionHarness) !== 'codex' ||
        codexThread.files.some(
          (path) => !path.endsWith('-' + codexThread.threadId + '.jsonl'),
        )))
  )
    throw new Error('Invalid session manifest.');
  const listed = new Set(['canopy-session.json']);
  const requireFile = (path: string): void => {
    if (!files.has(path) || listed.has(path))
      throw new Error('Invalid session file.');
    listed.add(path);
  };
  for (const item of repos) {
    if (
      item.remoteUrl !== undefined &&
      sessionRemote(item.remoteUrl) !== item.identityKey
    )
      throw new Error('Invalid repository identity.');
    if (item.diffFile) requireFile(item.diffFile);
  }
  const sources = new Set<string>();
  for (const attachment of parsed.inputAttachments ?? []) {
    if (sources.has(attachment.sourcePath))
      throw new Error('Repeated attachment.');
    sources.add(attachment.sourcePath);
    requireFile(attachment.file);
  }
  const history = claudeSession
    ? [claudeSession.file]
    : (codexThread?.files ?? []);
  for (const path of history) requireFile(path);
  if (listed.size !== files.size) throw new Error('Unlisted session file.');
  return { ...parsed, tab };
}
