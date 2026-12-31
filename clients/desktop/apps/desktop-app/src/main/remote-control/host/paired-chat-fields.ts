import type {
  ArchivedChatSummary,
  ChatQueueUpdatedEvent,
  ChatRuntimeState,
  ChatStateChange,
  ChatStateChangedEvent,
  ChatStateSnapshot,
  ChatTabsFile,
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedPendingQuestion,
  ChatToolOutputResponse,
  ChatTranscriptSearchResult,
  ChatVisualReadResult,
  EmptyCompletionRecovery,
  HostQueuedMessageView,
  ManagedDelegationTranscriptPageResult,
  ManagedDelegationTranscriptResult,
  ManagedDelegationTreeResult,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { serializeAgentArtifactReceipts } from '@canopy/protocol/agent-artifacts';
import { isProviderUsageLimitFrame } from '@canopy/desktop-shared/remote-control/provider-usage-limit';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { readSessionResumeFailure } from '@canopy/protocol/session-recovery';
import { isRepoRelativePath } from '@canopy/protocol/remote-control/channels';
import {
  ID_FIELD,
  pairedMessageId,
  sessionStandIn,
} from './paired-message-ids';

type Shape =
  | 'value'
  | 'numbers'
  | 'content'
  | { readonly list: Shape }
  | { readonly map: Shape }
  | {
      readonly fields: Readonly<Record<string, Shape>>;
      readonly first?: (record: Record<string, unknown>) => void;
      readonly then?: (record: Record<string, unknown>) => void;
    }
  | {
      readonly by: string;
      readonly kinds: Readonly<Record<string, Shape>>;
    }
  | { readonly rebuild: (value: unknown) => unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const own = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

function isNumbers(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'number' ||
    (isRecord(value) && Object.values(value).every(isNumbers))
  );
}

function crossIds(holder: object, key: string): void {
  const value: unknown = Reflect.get(holder, key);
  if (typeof value === 'string')
    Reflect.set(holder, key, pairedMessageId(value));
  else if (Array.isArray(value))
    Reflect.set(
      holder,
      key,
      value.map((id: unknown) =>
        typeof id === 'string' ? pairedMessageId(id) : id,
      ),
    );
}

function crossIdKeys(record: Record<string, unknown>): void {
  const entries = Object.entries(record);
  if (entries.every(([key]) => pairedMessageId(key) === key)) return;
  for (const [key] of entries) Reflect.deleteProperty(record, key);
  for (const [key, value] of entries) {
    const crossing = pairedMessageId(key);
    if (own(record, crossing)) throw new Error('A chat answer repeats an ID.');
    record[crossing] = value;
  }
}

function prune(holder: object, key: string | number, shape: Shape): boolean {
  const value: unknown = Reflect.get(holder, key);
  if (value === null) return true;
  if (shape === 'content') return true;
  if (shape === 'numbers') {
    if (isRecord(value)) crossIdKeys(value);
    return isNumbers(value);
  }
  if (shape === 'value')
    return (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    );
  if ('list' in shape) {
    if (!Array.isArray(value)) return false;
    for (let index = value.length - 1; index >= 0; index -= 1)
      if (!prune(value, index, shape.list)) value.splice(index, 1);
    return true;
  }
  if ('rebuild' in shape) return Reflect.set(holder, key, shape.rebuild(value));
  if (!isRecord(value)) return false;
  if ('map' in shape) {
    for (const entry of Object.keys(value))
      if (!prune(value, entry, shape.map)) Reflect.deleteProperty(value, entry);
    crossIdKeys(value);
    return true;
  }
  if ('by' in shape) {
    const kind = value[shape.by];
    const listed =
      typeof kind === 'string' && own(shape.kinds, kind)
        ? shape.kinds[kind]
        : undefined;
    return prune(holder, key, listed ?? { fields: { [shape.by]: 'value' } });
  }
  shape.first?.(value);
  for (const field of Object.keys(value)) {
    const allowed = own(shape.fields, field) ? shape.fields[field] : undefined;
    if (allowed === undefined || !prune(value, field, allowed))
      Reflect.deleteProperty(value, field);
    else if ((allowed === 'value' || allowed === LIST) && ID_FIELD.test(field))
      crossIds(value, field);
  }
  shape.then?.(value);
  return true;
}

function cutTo<T extends object>(value: T, shape: Shape): T {
  const holder = { value: structuredClone(value) };
  if (!prune(holder, 'value', shape))
    throw new Error('A chat answer does not have its expected form.');
  return holder.value;
}

function standInFor(id: unknown): string {
  return typeof id === 'string' && id.length > 0 ? sessionStandIn(id) : '';
}

function values<K extends string>(
  ...keys: readonly K[]
): Readonly<Record<string, Shape>> {
  return Object.fromEntries(keys.map((key) => [key, 'value']));
}

const LIST: Shape = { list: 'value' };

const BODY_REFERENCE: Shape = {
  fields: values(
    'version',
    'artifactId',
    'byteLength',
    'sha256',
    'encoding',
    'mediaType',
  ),
};
const VISUAL_REFERENCE: Shape = {
  fields: {
    ...values(
      'version',
      'visualId',
      'artifactId',
      'byteLength',
      'sha256',
      'mediaType',
      'title',
      'maxHeight',
    ),
    heights: { list: LIST },
  },
};
const AUTH_FAILURE: Shape = {
  fields: values(
    'dependencyClass',
    'dependencyId',
    'displayName',
    'failureClass',
    'recovery',
    'detail',
  ),
};
const RESUME_FAILURE: Shape = {
  fields: values('kind', 'provider', 'sessionId'),
};
const withholdResumedSession =
  (key: string) =>
  (record: Record<string, unknown>): void => {
    const failure = readSessionResumeFailure(record[key]);
    if (failure === undefined) {
      Reflect.deleteProperty(record, key);
      return;
    }
    for (const [field, value] of Object.entries(record))
      if (typeof value === 'string')
        record[field] = value.split(failure.sessionId).join('withheld');
    record[key] = { ...failure, sessionId: 'withheld' };
  };
const INTERRUPTION: Shape = { fields: values('reason', 'at') };

const ROUTE: Shape = {
  fields: {
    ...values(
      'selectedModelId',
      'selectedModelLabel',
      'runtimeModelLabel',
      'runtimeModelId',
      'harnessId',
      'runtimeKind',
      'runnerRegistrationId',
      'runtimeVersion',
      'adapterVersion',
      'modelSource',
      'providerType',
      'assignmentRevision',
      'routeId',
      'billingAuthority',
      'aiCreditsRouted',
      'requestedThinkingLevel',
      'effectiveThinkingLevel',
      'capabilitySnapshotHash',
      'capabilityGeneration',
      'policyRevision',
    ),
    capabilities: LIST,
    supportedThinkingLevels: LIST,
    agentOverlay: {
      fields: values(
        'agentDefinitionId',
        'agentDefinitionRevision',
        'agentDefinitionHash',
        'pluginProjectionHash',
      ),
    },
  },
};
const APPLY_FAILURE: Shape = {
  fields: {
    ...values('reason', 'omittedIssues', 'guidance'),
    issues: {
      list: {
        fields: values('path', 'reason', 'parentDiff', 'parentDiffTruncated'),
      },
    },
  },
};
const DELEGATE_ERROR: Shape = {
  fields: { ...values('code', 'message', 'retryable'), apply: APPLY_FAILURE },
};
const DELEGATE_CONTROL: Shape = {
  fields: {
    ...values('operationId', 'operation', 'status', 'error'),
    steeringDelivery: {
      fields: values(
        'kind',
        'attemptId',
        'providerTurnId',
        'reason',
        'fallback',
      ),
    },
    applyFailure: APPLY_FAILURE,
  },
};
const STOPPED_BY: Shape = {
  fields: values('kind', 'depth', 'delegationId', 'description'),
};
const DELEGATE_CAPABILITIES: Shape = {
  fields: {
    ...values('inherit', 'discovery', 'omittedItems', 'omittedSkipped'),
    items: { list: { fields: values('kind', 'name', 'source') } },
    skipped: { list: { fields: values('kind', 'name', 'reason') } },
  },
};
const DELEGATE_SNAPSHOT: Readonly<Record<string, Shape>> = {
  ...values(
    'depth',
    'nestedDelegation',
    'parentDelegationId',
    'parentDescription',
    'workspaceDiscarded',
    'runGeneration',
    'resultIndex',
    'delegationId',
    'status',
    'requestedModelId',
    'requestedModelLabel',
    'approvalPending',
    'partialText',
    'finalText',
    'outputTruncated',
    'stopReason',
    'cancelledByUser',
  ),
  routeSnapshot: ROUTE,
  reportedRoute: {
    fields: values('harnessId', 'runtimeModelId', 'runtimeModelLabel'),
  },
  permissions: { fields: { writePaths: LIST } },
  control: DELEGATE_CONTROL,
  isolatedWorkspace: {
    fields: values('revision', 'dirtyParentChangesIncluded'),
  },
  stopRequested: { fields: values('operationId', 'status') },
  workspaceObservation: {
    fields: values('consistency', 'headRevision', 'dirty', 'observedAt'),
  },
  capabilities: DELEGATE_CAPABILITIES,
  error: DELEGATE_ERROR,
  usage: 'numbers',
  stoppedBy: STOPPED_BY,
  childDelegationIds: LIST,
  nativeSessionId: { rebuild: standInFor },
};
const CARD_STATE: Shape = {
  fields: {
    ...values(
      'version',
      'cardRevision',
      'status',
      'prompt',
      'requestedModelId',
      'nestedDelegation',
      'workspaceDiscarded',
      'cancelledByUser',
      'outputTruncated',
      'detailOmitted',
    ),
    routeSnapshot: ROUTE,
    childDelegationIds: LIST,
    capabilities: DELEGATE_CAPABILITIES,
    isolatedWorkspace: {
      fields: values('revision', 'dirtyParentChangesIncluded'),
    },
    control: DELEGATE_CONTROL,
    stoppedBy: STOPPED_BY,
    canonical: {
      fields: {
        ...values(
          'status',
          'resultIndex',
          'stopReason',
          'finalText',
          'partialText',
          'answerUnavailable',
          'detailOmitted',
        ),
        error: DELEGATE_ERROR,
        usage: 'numbers',
        finalTextRef: BODY_REFERENCE,
        partialTextRef: BODY_REFERENCE,
      },
    },
  },
};

const BLOCKS: Readonly<Record<PersistedChatBlock['type'], Shape>> = {
  mcp_activation: { fields: values('type') },
  text: {
    first: withholdResumedSession('sessionResumeFailure'),
    fields: {
      sessionResumeFailure: RESUME_FAILURE,
      ...values(
        'type',
        'text',
        'verbatim',
        'errorCode',
        'providerErrorDetails',
      ),
      textRef: BODY_REFERENCE,
      steering: { fields: values('startsTurn', 'rootUserMessageId') },
      asyncQuestion: {
        fields: {
          ...values('requestId'),
          questions: {
            list: { fields: { ...values('title'), options: LIST } },
          },
        },
      },
      asyncQuestionAnswer: {
        fields: {
          ...values('requestId', 'startsTurn'),
          answers: {
            list: {
              fields: {
                ...values('question', 'freeformText'),
                selectedOptions: LIST,
              },
            },
          },
        },
      },
      botDecisionOverride: { fields: values('toolUseId', 'kind') },
      botModeChange: { fields: values('mode', 'sequence') },
      authFailure: AUTH_FAILURE,
      authFailures: { list: AUTH_FAILURE },
      antigravityVerification: { fields: values('url') },
      modelAccessFailure: {
        fields: values(
          'kind',
          'model',
          'modelLabel',
          'fallbackModel',
          'fallbackModelLabel',
        ),
      },
    },
  },
  file_references: {
    fields: {
      ...values('type'),
      references: {
        list: {
          fields: values(
            'displayPath',
            'absolutePath',
            'repoName',
            'kind',
            'textStart',
          ),
        },
      },
    },
  },
  image: { fields: values('type', 'path', 'dataUrl', 'alt') },
  thinking: { fields: { ...values('type', 'text'), textRef: BODY_REFERENCE } },
  tool_use: {
    fields: {
      ...values('type', 'toolUseId', 'toolName', 'input'),
      inputRef: BODY_REFERENCE,
      display: { fields: values('toolName', 'input') },
    },
  },
  tool_result: {
    fields: {
      ...values(
        'type',
        'toolUseId',
        'toolName',
        'output',
        'isError',
        'outputTruncated',
      ),
      interruption: INTERRUPTION,
      agentArtifacts: { rebuild: serializeAgentArtifactReceipts },
      fullOutputRef: BODY_REFERENCE,
      visualRef: VISUAL_REFERENCE,
      authFailure: AUTH_FAILURE,
      authFailures: { list: AUTH_FAILURE },
    },
  },
  turn_timer: {
    fields: {
      ...values(
        'type',
        'turnId',
        'userMessageId',
        'startedAt',
        'pausedAt',
        'resumedAt',
        'accumulatedPausedDurationMs',
        'completedAt',
        'outcome',
      ),
      pauseOwnerIds: LIST,
      spawnedBy: {
        fields: values(
          'taskId',
          'toolUseId',
          'event',
          'scheduled',
          'toolsLoaded',
          'peerMessage',
        ),
      },
    },
  },
  wake_boundary: {
    fields: values(
      'type',
      'turnId',
      'taskLabel',
      'spawningUserMessageId',
      'spawningToolUseId',
      'taskEvent',
      'scheduled',
      'toolsLoaded',
      'peerMessage',
    ),
  },
  hook_info: { fields: values('type', 'triggerName', 'timestamp') },
  automation_info: { fields: values('type', 'activityName', 'timestamp') },
  voice_turn: {
    fields: values(
      'type',
      'speaker',
      'text',
      'timestamp',
      'sessionId',
      'handoffId',
    ),
  },
  live_share_comment: {
    fields: values(
      'type',
      'commentId',
      'authorName',
      'authorRemoved',
      'own',
      'body',
      'timestamp',
      'anchorMessageId',
      'replyExcerpt',
      'byOwner',
      'continued',
    ),
  },
  live_share_presence: {
    fields: values('type', 'lineId', 'text', 'timestamp'),
  },
  compaction_info: {
    fields: values(
      'type',
      'timestamp',
      'provider',
      'interfaceMode',
      'reason',
      'summary',
    ),
  },
  claude_terminal_sync_warning: {
    fields: values('type', 'timestamp', 'message'),
  },
  session_restart_info: { fields: values('type', 'timestamp', 'provider') },
  account_proxy_switch: {
    fields: values(
      'type',
      'timestamp',
      'account',
      'previousAccount',
      'previousAtLimit',
      'provider',
      'sourceEventId',
    ),
  },
  claude_mods_skipped: {
    fields: {
      ...values('type', 'timestamp', 'sourceEventId'),
      mods: { list: { fields: values('pluginId', 'reason') } },
    },
  },
  rebase_resolution_info: {
    fields: values('type', 'kind', 'repoName', 'branchName', 'timestamp'),
  },
  builtin_gh_chat_info: {
    fields: values('type', 'kind', 'repoName', 'branchName', 'timestamp'),
  },
  pending_setup_info: { fields: values('type', 'timestamp') },
  approval_resolution_info: {
    fields: {
      ...values('type', 'timestamp', 'resolvedBy', 'mode', 'previousMode'),
      titles: LIST,
    },
  },
  approval_safety_denied_info: {
    fields: values(
      'type',
      'receiptId',
      'timestamp',
      'reason',
      'command',
      'mode',
      'turnUserMessageId',
      'toolUseId',
      'subagentId',
    ),
  },
  revert_info: {
    fields: {
      ...values(
        'type',
        'timestamp',
        'revertedFromMessageId',
        'revertedFromTimestamp',
        'totalInsertions',
        'totalDeletions',
      ),
      files: {
        list: {
          fields: values(
            'path',
            'status',
            'insertions',
            'deletions',
            'previousPath',
            'repoId',
            'repoName',
            'binary',
          ),
        },
      },
    },
  },
  codex_agent_call: {
    fields: {
      ...values(
        'type',
        'agentBlockId',
        'callId',
        'tool',
        'status',
        'senderThreadId',
        'prompt',
        'model',
        'reasoningEffort',
      ),
      receiverThreadIds: LIST,
      agentsStates: { map: { fields: values('status', 'message') } },
      receiverAgents: {
        map: {
          fields: values(
            'nickname',
            'role',
            'agentPath',
            'model',
            'reasoningEffort',
          ),
        },
      },
      receiverTimes: { map: { fields: values('startedAt', 'settledAt') } },
    },
  },
  delegated_agent_call: {
    fields: {
      ...DELEGATE_SNAPSHOT,
      ...values(
        'type',
        'agentBlockId',
        'sequence',
        'parentHarnessId',
        'parentTurnId',
        'parentToolCallId',
        'createdAt',
        'selectedModelId',
        'runtimeModelId',
        'targetHarnessId',
        'requestedThinkingLevel',
        'effectiveThinkingLevel',
        'description',
        'prompt',
        'executionMode',
        'transcriptStore',
        'streamRevision',
      ),
      partialTextRef: BODY_REFERENCE,
      finalTextRef: BODY_REFERENCE,
    },
  },
};

function keepSubagentThreadsOnly(message: Record<string, unknown>): void {
  const underAgent =
    typeof message.parentBlockId === 'string' ||
    typeof message.parentToolUseId === 'string';
  if (!underAgent) delete message.codexThreadId;
  if (!Array.isArray(message.blocks)) return;
  for (const block of message.blocks) {
    if (!isRecord(block) || block.type !== 'codex_agent_call') continue;
    if (!underAgent || block.senderThreadId !== message.codexThreadId)
      block.senderThreadId = standInFor(block.senderThreadId);
    if (!underAgent || block.tool === 'spawnAgent') continue;
    block.receiverThreadIds = [];
    block.agentsStates = {};
    delete block.receiverAgents;
    delete block.receiverTimes;
  }
}

function fileNamesOnly(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (name: unknown): name is string =>
          typeof name === 'string' && name !== '' && !/[/\\]/.test(name),
      )
    : [];
}

function keepNamedFilesOnly(message: Record<string, unknown>): void {
  keepSubagentThreadsOnly(message);
  const names = message.attachmentPaths;
  if (Array.isArray(names) && names.length === 0)
    delete message.attachmentPaths;
}

const AUTO_RESUME: Shape = {
  fields: values(
    'reason',
    'providerName',
    'resumesUserMessageId',
    'resendsUserMessage',
  ),
};
const AGENT_SENT: Shape = {
  fields: {
    ...values(
      'chatTitle',
      'projectLabel',
      'botName',
      'kind',
      'connectionId',
      'clientName',
      'verified',
      'userId',
      'delegationId',
      'title',
    ),
    sender: {
      fields: values(
        'kind',
        'projectType',
        'projectId',
        'taskId',
        'chatId',
        'botId',
        'executionId',
        'pipelineId',
        'stepId',
        'automationId',
      ),
    },
  },
};
const WATCHER_FIRED: Shape = {
  fields: {
    ...values('kind'),
    combinedWatchers: { list: { fields: values('kind', 'text') } },
  },
};
const MESSAGE: Shape = {
  fields: {
    attachmentPaths: { rebuild: fileNamesOnly },
    ...values<keyof PersistedChatMessage>(
      'id',
      'role',
      'timestamp',
      'hidden',
      'cancelled',
      'silent',
      'silentInput',
      'userMessageSource',
      'handoffPending',
      'parentToolUseId',
      'parentBlockId',
      'delegationSequence',
      'delegationDelivery',
      'codexThreadId',
      'codexTurnId',
      'inputMode',
      'claudeUuid',
    ),
    blocks: { list: { by: 'type', kinds: BLOCKS } },
    autoResume: AUTO_RESUME,
    agentSent: AGENT_SENT,
    delegationAuthor: {
      fields: values('kind', 'depth', 'delegationId', 'description'),
    },
    watcherFired: WATCHER_FIRED,
    blocksRef: {
      fields: { ...values('version', 'blockCount'), manifest: BODY_REFERENCE },
    },
    blocksOmitted: { fields: values('blockCount') },
  },
  then: keepNamedFilesOnly,
};

const TURN: Readonly<Record<string, Shape>> = {
  ...values('complete', 'recoveredFailed'),
  summary: 'numbers',
  outcomes: 'numbers',
  finalMessageIds: LIST,
};
const TURN_ENDS: Shape = { map: { fields: values('outcome', 'endedAt') } };
const PAGE_WINDOW: Readonly<Record<string, Shape>> = {
  ...values<keyof TranscriptPage>(
    'runTruncated',
    'view',
    'turnId',
    'before',
    'totalMessages',
    'transcriptRevision',
    'cursor',
  ),
  messageOrdinals: 'numbers',
  turns: {
    list: {
      fields: {
        ...TURN,
        ...values('id', 'start', 'end', 'before'),
        deniedToolUseIds: LIST,
        frameTimer: MESSAGE,
        continuations: { map: { fields: TURN } },
      },
    },
  },
  latestHumanMessage: MESSAGE,
  turnEnds: TURN_ENDS,
};
const PAGE: Shape = {
  fields: { ...PAGE_WINDOW, messages: { list: MESSAGE } },
};

const TRANSCRIPT: Shape = {
  fields: {
    ...values(
      'format',
      'committedMessageCount',
      'committedByteLength',
      'transcriptRevision',
      'hasActiveSidecar',
      'hasOrdinaryActiveRows',
      'committedDigest',
      'messageCount',
      'userMessageCount',
      'firstMessageAt',
      'lastMessageAt',
      'lastMessageId',
      'lastMessageRole',
      'lastAssistantPreview',
    ),
    todos: { list: { fields: values('id', 'content', 'status') } },
    taskTodos: { list: { fields: values('id', 'content', 'status') } },
  },
};
const BILLING_REFUSAL: Shape = {
  fields: values(
    'provider',
    'detectedAt',
    'userMessageId',
    'signInResolves',
    'billingOwner',
    'stamped',
  ),
};
const MODEL_CONFIG: Shape = {
  fields: values('thinkingLevel', 'speed', 'fastMode', 'contextWindow'),
};
const SELECTION_OWNER = 'content';
const PLUGIN_SELECTIONS: Shape = {
  fields: {
    collectionIds: LIST,
    bundleIds: LIST,
    skillRefs: {
      list: {
        fields: {
          ...values('sourceId', 'skillName'),
          owner: SELECTION_OWNER,
        },
      },
    },
    pluginRefs: {
      list: {
        fields: {
          ...values('marketplaceId', 'pluginName'),
          owner: SELECTION_OWNER,
        },
      },
    },
    mcpServerRefs: {
      list: {
        fields: { ...values('serverId', 'configId'), owner: SELECTION_OWNER },
      },
    },
    unresolvedCapabilities: 'content',
    mcpHttpAuthPreferences: 'content',
  },
};
const PLAN_EXIT: Shape = { fields: values('plan', 'source', 'reviewMode') };
const FILE_DIFF: Shape = {
  fields: {
    ...values(
      'path',
      'repoId',
      'previousPath',
      'source',
      'startTree',
      'endTree',
    ),
    turnDiff: {
      fields: {
        ...values('totalInsertions', 'totalDeletions', 'capturedAt'),
        files: {
          list: {
            fields: values(
              'path',
              'status',
              'insertions',
              'deletions',
              'previousPath',
              'repoId',
              'repoName',
              'binary',
            ),
          },
        },
        treeRefs: {
          list: {
            fields: values(
              'startTree',
              'endTree',
              'repoId',
              'startHeadCommitSha',
            ),
          },
        },
      },
    },
  },
};
const TAB_FIELDS: Readonly<Record<string, Shape>> = {
  ...values<keyof PersistedChatTab>(
    'title',
    'customTitle',
    'automaticTitleState',
    'description',
    'filePath',
    'fileViewMode',
    'pinned',
    'unread',
    'unreadMarkedManually',
    'markerRevision',
    'planMode',
    'proposalMode',
    'approvalMode',
    'interfaceMode',
    'thinkingLevel',
    'thinkingLevelExplicit',
    'codexFastModeEnabled',
    'model',
    'modelSelectionMode',
    'modelExplicitlyChosen',
    'providerType',
    'executionHarness',
    'executionHarnessExplicitlyChosen',
    'autoArchive',
    'transcriptLoaded',
    'pendingPlanExitRequestId',
    'trackedPlanId',
    'trackedPlanSource',
    'trackedPlanReviewStatus',
    'hasOutstandingProposal',
    'latestRevisionNumber',
    'lastAcceptedUserMessageId',
    'inheritedPluginDefaultsVersion',
    'deferredToolsAllowed',
  ),
  fileDiffContext: FILE_DIFF,
  pluginSelections: PLUGIN_SELECTIONS,
  disabledGlobalPluginSelections: PLUGIN_SELECTIONS,
  portablePluginSelections: {
    fields: {
      refs: 'content',
      mcpServers: { list: { fields: values('name', 'catalogId') } },
      unresolved: LIST,
    },
  },
  modelConfig: MODEL_CONFIG,
  pendingPlanExit: PLAN_EXIT,
  trackedPlanImplementation: {
    fields: values(
      'planId',
      'revisionNumber',
      'userMessageId',
      'startedAt',
      'outcome',
      'endedAt',
    ),
  },
  usage: {
    fields: values(
      'contextTokens',
      'contextWindow',
      'maxOutputTokens',
      'totalCostUsd',
      'inputTokens',
      'outputTokens',
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
      'durationMs',
      'durationApiMs',
      'numTurns',
      'model',
    ),
  },
  turnEnds: TURN_ENDS,
  transcript: TRANSCRIPT,
  transcriptWindow: { fields: PAGE_WINDOW },
  aiCreditsNoBillingSource: BILLING_REFUSAL,
  aiCreditsRefusedInputs: { list: BILLING_REFUSAL },
};
const FILE_FIELDS = [
  'filePath',
  'fileViewMode',
  'fileDiffContext',
] as const satisfies readonly (keyof PersistedChatTab)[];

function namesHostPath(diff: unknown): boolean {
  if (!isRecord(diff)) return false;
  const { turnDiff } = diff;
  const files: readonly unknown[] =
    isRecord(turnDiff) && Array.isArray(turnDiff.files) ? turnDiff.files : [];
  return [diff, ...files].some(
    (file) =>
      isRecord(file) &&
      [file.path, file.previousPath].some(
        (path) => path !== undefined && !isRepoRelativePath(path),
      ),
  );
}

function keepFileFields(
  record: Record<string, unknown>,
  isFile: boolean,
): void {
  for (const field of FILE_FIELDS)
    if (
      !isFile ||
      (field === 'fileDiffContext' && namesHostPath(record.fileDiffContext))
    )
      Reflect.deleteProperty(record, field);
}

interface TabScope {
  readonly projectId: string;
  readonly worktreeId: string;
}
const fileTabs = new Set<string>();
const MAX_FILE_TABS = 10_000;
const tabKey = ({ projectId, worktreeId }: TabScope, tabId: string): string =>
  JSON.stringify([projectId, worktreeId, tabId]);

function noteTabKind(scope: TabScope, tab: PersistedChatTab): void {
  const key = tabKey(scope, tab.id);
  fileTabs.delete(key);
  if (tab.kind !== 'file') return;
  fileTabs.add(key);
  if (fileTabs.size <= MAX_FILE_TABS) return;
  for (const oldest of fileTabs) {
    fileTabs.delete(oldest);
    return;
  }
}

function noteTabKinds(scope: TabScope, { tabs }: ChatTabsFile): void {
  for (const tab of tabs) noteTabKind(scope, tab);
}

const lostFileChanges = new Map<string, number>();
const MAX_LOST_TASKS = 1_000;
const taskKey = ({ projectId, worktreeId }: TabScope): string =>
  JSON.stringify([projectId, worktreeId]);

function noteLostFileChange(scope: TabScope): void {
  const key = taskKey(scope);
  const lost = (lostFileChanges.get(key) ?? 0) + 1;
  lostFileChanges.delete(key);
  lostFileChanges.set(key, lost);
  if (lostFileChanges.size <= MAX_LOST_TASKS) return;
  for (const oldest of lostFileChanges.keys()) {
    lostFileChanges.delete(oldest);
    return;
  }
}

export async function readTabsPastLostChanges<
  Answer extends { readonly tabsFile: ChatTabsFile },
>(scope: TabScope, read: () => Promise<Answer>): Promise<Answer> {
  const lost = lostFileChanges.get(taskKey(scope));
  let answer = await read();
  noteTabKinds(scope, answer.tabsFile);
  if (lostFileChanges.get(taskKey(scope)) !== lost) answer = await read();
  const revision: unknown = Reflect.get(answer, 'revision');
  if (typeof revision === 'number') readRevisions.set(scope, revision);
  return answer;
}

const readRevisions = new WeakMap<TabScope, number>();
export const revisionOfRead = (scope: TabScope): number | undefined =>
  readRevisions.get(scope);

export const UNREAD_TAB_FIELDS = 'unreadTabFields';
const ADDED_TAB_FIELDS: readonly string[] = [
  'scheduledSendDraft',
  'selectedRepoId',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
] satisfies readonly (keyof PersistedChatTab)[];
const UNREAD_NAMES: Shape = {
  rebuild: (names) =>
    Array.isArray(names)
      ? names.filter(
          (name: unknown) =>
            typeof name === 'string' &&
            (own(TAB_FIELDS, name) || ADDED_TAB_FIELDS.includes(name)),
        )
      : undefined,
};
const TAB: Shape = {
  first: (tab) => keepFileFields(tab, tab.kind === 'file'),
  fields: {
    ...TAB_FIELDS,
    [UNREAD_TAB_FIELDS]: UNREAD_NAMES,
    ...values<keyof PersistedChatTab>('id', 'createdAt', 'kind', 'readOnly'),
    messages: { list: MESSAGE },
  },
};
const QUESTION: Shape = {
  fields: {
    ...values<keyof PersistedPendingQuestion>(
      'requestId',
      'chatId',
      'delivery',
      'dismissedAt',
      'answeredAt',
      'toolUseId',
      'questionOwner',
    ),
    questions: {
      list: {
        fields: {
          ...values(
            'id',
            'header',
            'question',
            'multiSelect',
            'allowOther',
            'secret',
            'keepTextOnPick',
            'control',
            'required',
            'placeholder',
          ),
          options: LIST,
          optionDescriptions: LIST,
          secretRequest: {
            fields: {
              ...values('reason', 'agentName', 'accessMode', 'storage'),
              secrets: {
                list: {
                  fields: {
                    ...values(
                      'name',
                      'label',
                      'description',
                      'kind',
                      'required',
                      'held',
                    ),
                    hint: { fields: values('prefix', 'minLength') },
                  },
                },
              },
            },
          },
        },
      },
    },
    answers: {
      list: {
        fields: {
          ...values('questionId', 'question', 'freeformText', 'answeredBy'),
          selectedOptions: LIST,
        },
      },
    },
  },
};
const ARCHIVE: Shape = {
  fields: values<keyof ArchivedChatSummary>(
    'chatId',
    'title',
    'customTitle',
    'description',
    'providerType',
    'model',
    'turnCount',
    'archivedAt',
    'createdAt',
    'restorable',
    'unread',
    'archived',
  ),
};
const RUNTIME: Shape = {
  fields: {
    ...values<keyof ChatRuntimeState>('status', 'lastActivityAt'),
    emptyCompletionRecovery: {
      fields: values<keyof EmptyCompletionRecovery>(
        'turnUserMessageId',
        'detectedAt',
        'automaticRetryAllowed',
      ),
    },
    queuedMessageIds: LIST,
    steeringCapabilities: {
      fields: values(
        'provider',
        'generation',
        'steer',
        'withdraw',
        'interrupt',
        'steerBlockedReason',
      ),
    },
    activeTurn: { fields: values('userMessageId', 'startedAt') },
    error: { fields: values('code', 'message', 'retryable', 'occurredAt') },
    transientRetry: {
      fields: values(
        'provider',
        'active',
        'attempt',
        'maxAttempts',
        'nextRetryAt',
        'exhausted',
      ),
    },
  },
};
const TABS_FILE: Shape = {
  fields: {
    ...values<keyof ChatTabsFile>(
      'version',
      'revision',
      'activeTabId',
      'lastActiveEditableChatId',
      'lastActiveChatProvider',
    ),
    tabs: { list: TAB },
    pendingQuestions: { list: QUESTION },
  },
};
const STATE: Shape = {
  fields: {
    ...values<keyof ChatStateSnapshot>(
      'schemaVersion',
      'projectId',
      'worktreeId',
      'revision',
      'recoveryError',
    ),
    tabsFile: TABS_FILE,
    archives: { list: ARCHIVE },
    runtimeByChatId: { map: RUNTIME },
    queue: {
      list: {
        fields: {
          ...values('projectId', 'worktreeId', 'chatId'),
          queue: {
            list: {
              fields: values(
                'id',
                'text',
                'origin',
                'enqueuedAtMs',
                'revision',
              ),
            },
          },
        },
      },
    },
  },
};

const CHANGES: Readonly<Record<ChatStateChange['type'], Shape>> = {
  'delegation.card_state_updated': {
    fields: {
      ...values(
        'type',
        'chatId',
        'delegationId',
        'runGeneration',
        'cardRevision',
        'streamRevision',
      ),
      cardState: CARD_STATE,
    },
  },
  'transcript.updated': {
    fields: { ...values('type', 'chatId', 'reset'), transcript: TRANSCRIPT },
  },
  'tab.upserted': {
    fields: {
      ...values('type'),
      tab: TAB,
      [UNREAD_TAB_FIELDS]: UNREAD_NAMES,
    },
  },
  'tab.removed': { fields: values('type', 'tabId') },
  'tab.metadata_patched': {
    fields: { ...values('type', 'tabId'), patch: { fields: TAB_FIELDS } },
  },
  'tab.order_changed': { fields: { ...values('type'), tabIds: LIST } },
  'tab.active_changed': {
    fields: values(
      'type',
      'activeTabId',
      'lastActiveEditableChatId',
      'lastActiveChatProvider',
    ),
  },
  'message.upserted': {
    fields: { ...values('type', 'chatId', 'afterMessageId'), message: MESSAGE },
  },
  'message.removed': { fields: values('type', 'chatId', 'messageId') },
  'messages.replaced': {
    fields: {
      ...values('type', 'chatId'),
      messages: { list: MESSAGE },
      removedMessageIds: LIST,
    },
  },
  'pending_question.upserted': {
    fields: { ...values('type'), question: QUESTION },
  },
  'pending_question.removed': {
    fields: values('type', 'requestId', 'chatId'),
  },
  'runtime.patched': {
    fields: { ...values('type', 'chatId'), runtime: RUNTIME },
  },
  'archive.upserted': { fields: { ...values('type'), archive: ARCHIVE } },
  'archive.removed': { fields: values('type', 'archiveEntryId', 'chatId') },
  'archive.read_state_changed': {
    fields: values('type', 'archiveEntryId', 'chatId', 'unread'),
  },
  'messages.omitted': { fields: values('type', 'chatId') },
  'chat.initiated': {
    fields: {
      ...values(
        'type',
        'chatId',
        'userMessageId',
        'presentation',
        'acceptedAt',
      ),
      origin: { fields: values('kind', 'sourceId', 'occurrenceKey') },
    },
  },
};
const EVENT: Shape = {
  fields: {
    ...values<keyof ChatStateChangedEvent>(
      'schemaVersion',
      'eventId',
      'occurredAt',
      'projectId',
      'worktreeId',
      'baseRevision',
      'revision',
    ),
    changes: { list: { by: 'type', kinds: CHANGES } },
  },
};

export const cutPairedChatState = (
  state: ChatStateSnapshot,
): ChatStateSnapshot => {
  noteTabKinds(state, state.tabsFile);
  return cutTo(state, STATE);
};

export const cutPairedTabsFile = (
  tabsFile: ChatTabsFile,
  scope: TabScope,
): ChatTabsFile => {
  noteTabKinds(scope, tabsFile);
  return cutTo(tabsFile, TABS_FILE);
};

export const cutPairedArchivedTab = (tab: PersistedChatTab): PersistedChatTab =>
  cutTo(tab, {
    fields: {
      ...values<keyof PersistedChatTab>(
        'id',
        'title',
        'customTitle',
        'description',
        'createdAt',
        'kind',
        'model',
        'providerType',
        'executionHarness',
        'executionHarnessExplicitlyChosen',
        'thinkingLevel',
        'planMode',
        'pinned',
        'unread',
        'readOnly',
        'transcriptLoaded',
        'importedFrom',
      ),
      messages: { list: MESSAGE },
      transcriptWindow: { fields: PAGE_WINDOW },
      forkedFrom: {
        fields: values(
          'projectId',
          'worktreeId',
          'chatId',
          'continuedFromProvider',
          'atMessageId',
          'resumePointRequired',
          'modelContext',
        ),
      },
    },
  });

const RESTORED_FIELDS: Shape = {
  fields: {
    ...values<keyof PersistedChatTab>(
      'selectedRepoId',
      'subscriptionBillingOverride',
    ),
    aiCreditsRouting: {
      fields: values('active', 'scope', 'activatedAt', 'resetsAt', 'modelId'),
    },
    scheduledSendDraft: { fields: values('runAt') },
  },
};
export const cutRestoredFields = (
  settings: Partial<PersistedChatTab>,
): Partial<PersistedChatTab> => cutTo(settings, RESTORED_FIELDS);

export const cutPairedPlugins = (
  lists: Partial<PersistedChatTab>,
): Partial<PersistedChatTab> =>
  cutTo(lists, {
    fields: {
      pluginSelections: PLUGIN_SELECTIONS,
      disabledGlobalPluginSelections: PLUGIN_SELECTIONS,
    },
  });

export const cutPairedPlan = (
  plan: Partial<PersistedChatTab>,
): Partial<PersistedChatTab> =>
  cutTo(plan, {
    fields: {
      pendingPlanExit: PLAN_EXIT,
      ...values<keyof PersistedChatTab>(
        'pendingPlanExitRequestId',
        'trackedPlanSource',
        'trackedPlanId',
        'trackedPlanReviewStatus',
        'latestRevisionNumber',
        'hasOutstandingProposal',
      ),
    },
  });

export const cutPairedQueue = (
  chats: ChatQueueUpdatedEvent[],
): ChatQueueUpdatedEvent[] =>
  cutTo(chats, {
    list: {
      fields: {
        ...values<keyof ChatQueueUpdatedEvent>(
          'projectId',
          'worktreeId',
          'chatId',
          'restartHeldByBackgroundWork',
        ),
        waitingDelegationIds: LIST,
        queue: {
          list: {
            fields: {
              ...values<keyof HostQueuedMessageView>(
                'id',
                'supersedesUserMessageId',
                'promptSource',
                'text',
                'inputMode',
                'origin',
                'enqueuedAtMs',
                'revision',
                'turnPhase',
                'editLocked',
                'forceLocked',
                'canSteer',
                'steerBlockedByCapabilityChange',
                'heldRemoteSenderLabel',
                'retryable',
                'heldUntilRetry',
                'blockedByBackgroundWork',
              ),
              waitingReason: 'content',
              steerRefusal: 'content',
              queueStall: { fields: values('reason', 'canStartNow') },
              retryBlockedReason: 'content',
              restartHeldChanges: 'content',
              fileReferences: 'content',
              attachmentPaths: LIST,
              attachmentPromptContexts: 'content',
              autoResume: AUTO_RESUME,
              watcherFired: WATCHER_FIRED,
              agentSent: AGENT_SENT,
            },
          },
        },
      },
    },
  });

export const cutPairedTranscriptPage = (page: TranscriptPage): TranscriptPage =>
  cutTo(page, PAGE);

export const cutPairedChatEvent = (
  event: ChatStateChangedEvent,
): ChatStateChangedEvent => {
  const changes = event.changes.map((change): ChatStateChange => {
    if (change.type === 'tab.upserted') noteTabKind(event, change.tab);
    if (change.type !== 'tab.metadata_patched') return change;
    const patch = { ...change.patch };
    const isFile = fileTabs.has(tabKey(event, change.tabId));
    if (!isFile && FILE_FIELDS.some((field) => field in patch))
      noteLostFileChange(event);
    keepFileFields(patch, isFile);
    return { ...change, patch };
  });
  return cutTo({ ...event, changes }, EVENT);
};

export const cutPairedSearchResult = (
  result: ChatTranscriptSearchResult,
): ChatTranscriptSearchResult =>
  cutTo(result, {
    fields: {
      ...values('totalCount'),
      matches: {
        list: {
          fields: values('renderMessageId', 'messageId', 'turnId', 'count'),
        },
      },
    },
  });

export const cutPairedToolOutput = (
  page: ChatToolOutputResponse,
): ChatToolOutputResponse =>
  cutTo(page, { fields: values('text', 'nextOffset', 'byteLength') });

export const cutPairedImage = (
  reply: { dataUrl: string } | { busy: true } | null,
): { dataUrl: string } | { busy: true } | null =>
  reply && cutTo(reply, { fields: values('dataUrl', 'busy') });

export const cutPairedVisual = (
  range: ChatVisualReadResult,
): ChatVisualReadResult =>
  cutTo(range, {
    fields: values('data', 'offset', 'length', 'byteLength', 'sha256'),
  });

const DELEGATE_ITEMS: Shape = {
  list: {
    fields: {
      ...values(
        'id',
        'sequence',
        'occurredAt',
        'truncated',
        'type',
        'text',
        'delivery',
        'toolName',
        'input',
        'output',
        'isError',
      ),
      author: {
        fields: values('kind', 'depth', 'delegationId', 'description'),
      },
    },
  },
};

export const cutPairedDelegateTree = (
  result: ManagedDelegationTreeResult,
): ManagedDelegationTreeResult =>
  cutTo(result, {
    fields: {
      ...values('ok', 'error'),
      entries: {
        list: {
          fields: {
            ...values(
              'description',
              'prompt',
              'executionMode',
              'runGeneration',
              'sequence',
              'createdAt',
              'runStartedAt',
              'runSettledAt',
              'parentHarnessId',
            ),
            snapshot: { fields: DELEGATE_SNAPSHOT },
          },
        },
      },
    },
  });

export const cutPairedDelegateTranscript = (
  result: ManagedDelegationTranscriptResult,
): ManagedDelegationTranscriptResult =>
  cutTo(result, {
    fields: { ...values('ok', 'error'), items: DELEGATE_ITEMS },
  });

export const cutPairedDelegateTranscriptPage = (
  result: ManagedDelegationTranscriptPageResult,
): ManagedDelegationTranscriptPageResult =>
  cutTo(result, {
    fields: {
      ...values(
        'ok',
        'code',
        'error',
        'runGeneration',
        'revision',
        'hasMore',
        'unchanged',
      ),
      task: { fields: values('description', 'prompt', 'executionMode') },
      snapshot: { fields: DELEGATE_SNAPSHOT },
      items: DELEGATE_ITEMS,
    },
  });

const BLOCK: Shape = { by: 'type', kinds: BLOCKS };
const DELEGATE_CHILD_READS = {
  page: PAGE,
  content: {
    fields: values('text', 'nextOffset', 'byteLength', 'runTruncated'),
  },
  blocks: {
    fields: {
      ...values(
        'projection',
        'messageId',
        'firstBlockOrdinal',
        'blockCount',
        'nextBlockOrdinal',
        'cursor',
        'transcriptRevision',
        'runTruncated',
      ),
      entries: {
        list: {
          fields: {
            ...values('kind', 'ordinal', 'reason', 'blockType'),
            block: BLOCK,
            omittedFields: LIST,
          },
        },
      },
    },
  },
} satisfies Readonly<Record<string, Shape>>;

export function cutPairedDelegateChildRead(
  kind: keyof typeof DELEGATE_CHILD_READS,
  value: unknown,
): unknown {
  if (!isRecord(value))
    throw new Error('A chat answer does not have its expected form.');
  return cutTo(value, DELEGATE_CHILD_READS[kind]);
}

const PROVIDER_BLOCK: Shape = {
  by: 'type',
  kinds: {
    text: { fields: values('type', 'text') },
    thinking: { fields: values('type', 'text', 'thinking') },
    tool_use: { fields: { ...values('type', 'id', 'name'), input: 'content' } },
    tool_result: {
      fields: {
        ...values('type', 'tool_use_id', 'is_error'),
        content: 'content',
      },
    },
  },
};
const PROVIDER_MESSAGE: Shape = {
  fields: {
    ...values('id', 'role', 'model', 'stop_reason'),
    usage: 'numbers',
    content: { list: PROVIDER_BLOCK },
  },
};
const PROMPT: Shape = {
  fields: {
    ...values(
      'type',
      'userMessageId',
      'text',
      'original_text',
      'timestamp',
      'provider',
      'canopy_turn_user_message_id',
    ),
    message: MESSAGE,
    messages: { list: MESSAGE },
    canopy_persisted_messages: { list: MESSAGE },
  },
};
const RETRY_STATE: Shape = {
  fields: values(
    'type',
    'provider',
    'active',
    'attempt',
    'maxAttempts',
    'nextRetryAt',
    'exhausted',
  ),
};
const GATEWAY_TURN_FAILED: Shape = {
  fields: values(
    'type',
    'turnUserMessageId',
    'canopy_turn_user_message_id',
    'gatewayOrganizationId',
    'gatewayName',
    'stage',
    'nothingSent',
    'status',
    'providerErrorDetail',
  ),
};
const PROMPT_SUGGESTION: Shape = {
  fields: values('type', 'text', 'turnUserMessageId'),
};
const CHAT_NOTICE: Shape = { fields: values('type', 'text') };
const PROVIDER_EVENTS: Readonly<Record<string, Shape>> = {
  assistant: {
    fields: {
      ...values('type', 'uuid', 'parent_tool_use_id', 'isSynthetic'),
      message: PROVIDER_MESSAGE,
    },
  },
  user: {
    fields: {
      ...values('type', 'uuid', 'parent_tool_use_id', 'isSynthetic'),
      message: PROVIDER_MESSAGE,
    },
  },
  stream_event: {
    fields: {
      ...values('type', 'parent_tool_use_id'),
      event: {
        fields: {
          ...values('type', 'index'),
          delta: {
            fields: values(
              'type',
              'text',
              'thinking',
              'partial_json',
              'stop_reason',
            ),
          },
          usage: 'numbers',
          content_block: PROVIDER_BLOCK,
          message: PROVIDER_MESSAGE,
        },
      },
    },
  },
  result: {
    first: withholdResumedSession('canopy_session_recovery'),
    fields: {
      canopy_session_recovery: RESUME_FAILURE,
      ...values(
        'type',
        'subtype',
        'is_error',
        'result',
        'duration_ms',
        'num_turns',
        'total_cost_usd',
        'canopy_session_continues',
        'canopy_cancelled',
        'stop_reason',
        'terminal_reason',
      ),
      errors: LIST,
      usage: 'numbers',
      modelUsage: 'numbers',
    },
  },
  error: {
    first: withholdResumedSession('canopy_session_recovery'),
    fields: {
      canopy_session_recovery: RESUME_FAILURE,
      ...values('type', 'error', 'message', 'code', 'canopy_cancelled'),
    },
  },
  system: {
    fields: {
      ...values(
        'type',
        'subtype',
        'task_id',
        'tool_use_id',
        'status',
        'description',
        'summary',
        'is_backgrounded',
        'ambient',
        'task_type',
        'last_tool_name',
        'canopy_synthetic',
      ),
      usage: 'numbers',
    },
  },
  canopy_user_prompt: PROMPT,
  canopy_user_prompt_accepted: PROMPT,
  canopy_injected_prompt: PROMPT,
  canopy_transient_retry_state: RETRY_STATE,
  canopy_gateway_turn_failed: GATEWAY_TURN_FAILED,
  canopy_prompt_suggestion: PROMPT_SUGGESTION,
  canopy_chat_notice: CHAT_NOTICE,
  claude_terminal_transcript_sync: {
    fields: {
      ...values(
        'type',
        'importedEventCount',
        'replayedFromStart',
        'title',
        'model',
        'thinkingLevel',
        'approvalMode',
        'planMode',
      ),
      modelConfig: MODEL_CONFIG,
      messages: { list: MESSAGE },
    },
  },
  text_delta: { fields: values('type', 'text', 'delta', 'index') },
  thinking_delta: { fields: values('type', 'text', 'delta', 'index') },
};

function cutProviderEvent(
  event: unknown,
  kinds: Readonly<Record<string, Shape>>,
): unknown {
  if (!isRecord(event) || !isRecord(event.data)) return null;
  const { type } = event.data;
  if (typeof type !== 'string' || !own(kinds, type)) return null;
  return cutTo(event, {
    fields: {
      ...values('projectId', 'worktreeId', 'chatId'),
      data: { by: 'type', kinds },
    },
  });
}

const WEB_NOTICE_FIELDS: Readonly<Record<string, Shape>> = {
  ...values(
    'type',
    'id',
    'uuid',
    'parent_tool_use_id',
    'text',
    'delta',
    'result',
    'message',
    'error',
    'error_code',
    'is_error',
    'terminal_reason',
    'canopy_session_continues',
    'canopy_turn_user_message_id',
    'canopy_display_error_code',
    'canopy_provider_error_details',
  ),
  content: { list: PROVIDER_BLOCK },
  canopy_session_recovery: RESUME_FAILURE,
  canopy_antigravity_verification: { fields: values('url') },
  canopy_model_access_failure: {
    fields: values(
      'kind',
      'model',
      'modelLabel',
      'fallbackModel',
      'fallbackModelLabel',
    ),
  },
};
const WEB_MESSAGE_FIELDS: Readonly<Record<string, Shape>> = {
  ...WEB_NOTICE_FIELDS,
  ...values('message_id'),
};
const WEB_MESSAGE: Shape = {
  first: withholdResumedSession('canopy_session_recovery'),
  fields: WEB_MESSAGE_FIELDS,
};
const WEB_TOOL_VISUALS: Shape = {
  list: {
    fields: { ...values('sourceToken', 'messageId'), visual: VISUAL_REFERENCE },
  },
};
const WEB_SDK_MESSAGE: Shape = {
  fields: {
    ...WEB_MESSAGE_FIELDS,
    message: PROVIDER_MESSAGE,
    canopy_tool_visuals: WEB_TOOL_VISUALS,
  },
};
const WEB_CODEX_ITEM: Shape = {
  fields: {
    ...values('type', 'turn_id'),
    item: {
      fields: {
        ...values(
          'id',
          'type',
          'status',
          'text',
          'summary_text',
          'command',
          'exit_code',
          'aggregated_output',
          'server',
          'tool',
          'success',
        ),
        arguments: 'content',
        content_items: 'content',
        result: 'content',
        error: 'content',
      },
    },
  },
};
const WEB_CODEX_END: Shape = {
  fields: {
    ...values('type', 'turn_id', 'message'),
    error: { fields: values('message') },
  },
};
const WEB_EVENTS: Readonly<Record<string, Shape>> = {
  assistant: WEB_SDK_MESSAGE,
  user: WEB_SDK_MESSAGE,
  result: WEB_MESSAGE,
  error: WEB_MESSAGE,
  cancelled: WEB_MESSAGE,
  'turn.completed': WEB_MESSAGE,
  'turn.failed': WEB_MESSAGE,
  'turn.cancelled': WEB_MESSAGE,
  canopy_auth_failure: WEB_MESSAGE,
  canopy_ai_credits_no_billing_source: WEB_MESSAGE,
  codex: {
    fields: {
      ...values(
        'type',
        'canopy_execution_turn_id',
        'canopy_turn_user_message_id',
      ),
      canopy_tool_visuals: WEB_TOOL_VISUALS,
      event: {
        by: 'type',
        kinds: {
          'item.started': WEB_CODEX_ITEM,
          'item.updated': WEB_CODEX_ITEM,
          'item.completed': WEB_CODEX_ITEM,
          error: WEB_CODEX_END,
          'turn.completed': WEB_CODEX_END,
          'turn.failed': WEB_CODEX_END,
          'turn.cancelled': WEB_CODEX_END,
        },
      },
    },
  },
  canopy_assistant_patch: {
    fields: {
      ...values(
        'type',
        'provider',
        'messageId',
        'role',
        'timestamp',
        'revision',
        'canopy_turn_user_message_id',
      ),
      patches: {
        list: { fields: { ...values('index', 'appendText'), block: BLOCK } },
      },
      canopy_tool_visuals: WEB_TOOL_VISUALS,
    },
  },
  canopy_delegation: {
    fields: {
      ...values('type'),
      delegation: {
        fields: {
          ...values(
            'delegationId',
            'runGeneration',
            'sequence',
            'parentHarnessId',
            'parentTurnId',
            'parentToolCallId',
            'createdAt',
            'transcriptMode',
            'transcriptStore',
          ),
          task: {
            fields: values(
              'description',
              'prompt',
              'executionMode',
              'fastMode',
            ),
          },
          snapshot: { fields: DELEGATE_SNAPSHOT },
          transcript: DELEGATE_ITEMS,
        },
      },
    },
  },
  canopy_account_proxy_switch: {
    fields: values(
      'type',
      'timestamp',
      'account',
      'previousAccount',
      'previousAtLimit',
      'provider',
      'sourceEventId',
    ),
  },
  canopy_claude_mods_skipped: {
    fields: {
      ...values('type', 'timestamp', 'sourceEventId'),
      mods: { list: { fields: values('pluginId', 'reason') } },
    },
  },
  canopy_transient_retry_state: RETRY_STATE,
  canopy_gateway_turn_failed: GATEWAY_TURN_FAILED,
  canopy_chat_notice: CHAT_NOTICE,
};

const WEB_UNCOMMITTED_EVENTS: Readonly<Record<string, Shape>> = {
  result: WEB_MESSAGE,
  error: WEB_MESSAGE,
  cancelled: WEB_MESSAGE,
  canopy_auth_failure: WEB_MESSAGE,
  canopy_ai_credits_no_billing_source: WEB_MESSAGE,
  canopy_transient_retry_state: RETRY_STATE,
  canopy_gateway_turn_failed: GATEWAY_TURN_FAILED,
  canopy_chat_notice: CHAT_NOTICE,
};

const forHosted = (
  kinds: Readonly<Record<string, Shape>>,
): Readonly<Record<string, Shape>> => ({
  ...kinds,
  result: {
    first: withholdResumedSession('canopy_session_recovery'),
    fields: WEB_NOTICE_FIELDS,
  },
});
const HOSTED_EVENTS = forHosted(WEB_EVENTS);
const HOSTED_UNCOMMITTED_EVENTS = forHosted(WEB_UNCOMMITTED_EVENTS);

export function cutProviderEventFor(kind: DeviceKind, event: unknown): unknown {
  switch (kind) {
    case 'desktop':
      return cutProviderEvent(event, PROVIDER_EVENTS);
    case 'mobile':
      return cutProviderEvent(event, {
        canopy_prompt_suggestion: PROMPT_SUGGESTION,
      });
    case 'browser':
    case 'hosted': {
      if (isRecord(event) && isProviderUsageLimitFrame(event.data)) return null;
      const committed = isRecord(event) && event.committed === true;
      if (kind === 'hosted')
        return cutProviderEvent(
          event,
          committed ? HOSTED_EVENTS : HOSTED_UNCOMMITTED_EVENTS,
        );
      return cutProviderEvent(
        event,
        committed ? WEB_EVENTS : WEB_UNCOMMITTED_EVENTS,
      );
    }
  }
}
