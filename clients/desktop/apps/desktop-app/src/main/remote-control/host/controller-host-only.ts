import {
  isIssueSnapshotPromptKind,
  issueSnapshotPromptKind,
  LEGACY_LINEAR_TICKET_PROMPT_KIND,
  LINEAR_ISSUE_TRACKER,
} from '@canopy/protocol/issue-trackers';
import type { SessionGrant } from '../transport/session-manager';

const MAX_DEPTH = 16;

type Position =
  | 'tab'
  | 'tabs'
  | 'message'
  | 'messages'
  | 'question'
  | 'questions'
  | 'queued-rows'
  | 'queued-row'
  | 'ledger'
  | 'ledger-rows'
  | 'ledger-row'
  | 'ledger-attempts'
  | 'ledger-attempt'
  | 'queue-intent'
  | 'request'
  | 'attachment-contexts'
  | 'other';

const HOST_ONLY_KEYS: Partial<Record<Position, readonly string[]>> = {
  tab: ['remoteTurnLatch', 'remoteTurnPendingBind'],
  message: [
    'remoteInput',
    'writtenByPerson',
    'botModeOrigins',
    'botModeOriginsUnrecorded',
    'scopedCaller',
    'voiceHandoff',
    'continuesAutomated',
  ],
  request: [
    'remoteInput',
    'remoteSenderLabel',
    'queuedPlanImplementation',
    'botModeOrigins',
    'botModeOriginsUnrecorded',
    'writtenByPerson',
    'legacyCodexEffort',
  ],
  question: ['remoteAnswerTurnId'],
  'queued-row': ['returnedPrompts'],
  'ledger-row': ['returnedPrompts'],
  'queue-intent': ['remote'],
};

const ITEM_POSITION: Partial<Record<Position, Position>> = {
  tabs: 'tab',
  messages: 'message',
  questions: 'question',
  'queued-rows': 'queued-row',
  'ledger-rows': 'ledger-row',
  'ledger-attempts': 'ledger-attempt',
};

const TOOL_CONTENT_KEYS: ReadonlySet<string> = new Set(['input', 'arguments']);

const LINEAR_ISSUE_PROMPT_KIND = issueSnapshotPromptKind(
  LINEAR_ISSUE_TRACKER.id,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOtherTrackerSnapshot(value: unknown): boolean {
  return (
    isRecord(value) &&
    isIssueSnapshotPromptKind(value.promptKind) &&
    value.promptKind !== LINEAR_ISSUE_PROMPT_KIND
  );
}

function withLegacyIssueSource(
  value: Record<string, unknown>,
): Record<string, unknown> {
  if (
    value.type !== 'worktree.create_from' ||
    value.source !== 'issue' ||
    (value.provider !== undefined && value.provider !== LINEAR_ISSUE_TRACKER.id)
  )
    return value;
  return {
    ...Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'provider'),
    ),
    source: 'linear',
  };
}

export interface ControllerHostOnlyReader {
  readonly issueSnapshotKinds?: boolean;
}

function childPosition(
  parent: Record<string, unknown>,
  key: string,
  position: Position,
): Position {
  switch (key) {
    case 'tabs':
      return 'tabs';
    case 'tab':
      return 'tab';
    case 'patch':
      return parent.type === 'tab.metadata_patched' ? 'tab' : 'other';
    case 'messages':
    case 'canopy_persisted_messages':
      return 'messages';
    case 'message':
    case 'latestHumanMessage':
      return 'message';
    case 'pendingQuestions':
      return 'questions';
    case 'question':
      return 'question';
    case 'queuedMessages':
      return 'queued-rows';
    case 'inputDelivery':
      return 'ledger';
    case 'rows':
      return position === 'ledger' ? 'ledger-rows' : 'other';
    case 'request':
      return position === 'queued-row' ? 'request' : 'other';
    case 'payload':
      return position === 'ledger-row' ? 'request' : 'other';
    case 'attempts':
      return position === 'ledger-row' ? 'ledger-attempts' : 'other';
    case 'queueIntent':
      return position === 'ledger-row' ? 'queue-intent' : 'other';
    case 'payloadSnapshot':
      return position === 'ledger-attempt' ? 'request' : 'other';
    case 'attachmentPromptContexts':
      return 'attachment-contexts';
    default:
      return 'other';
  }
}

interface StripOptions {
  readonly includeVerificationLink: boolean;
  readonly legacyIssueKinds: boolean;
}

function strip(
  value: unknown,
  depth: number,
  position: Position,
  options: StripOptions,
): unknown {
  if (depth > MAX_DEPTH) return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) {
    const itemPosition = ITEM_POSITION[position] ?? 'other';
    const kept =
      options.legacyIssueKinds && position === 'attachment-contexts'
        ? value.filter((item) => !isOtherTrackerSnapshot(item))
        : value;
    let changed = kept.length !== value.length;
    const items = kept.map((item) => {
      const next = strip(item, depth + 1, itemPosition, options);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (!isRecord(value)) return value;
  const source = options.legacyIssueKinds
    ? withLegacyIssueSource(value)
    : value;
  const dropped = HOST_ONLY_KEYS[position];
  let changed = source !== value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) {
    if (dropped?.includes(key)) {
      changed = true;
      continue;
    }
    if (
      !options.includeVerificationLink &&
      (key === 'canopy_antigravity_verification' ||
        key === 'antigravityVerification') &&
      isRecord(child) &&
      'url' in child
    ) {
      result[key] = {};
      changed = true;
      continue;
    }
    if (
      options.legacyIssueKinds &&
      key === 'promptKind' &&
      isIssueSnapshotPromptKind(child)
    ) {
      changed = true;
      if (child === LINEAR_ISSUE_PROMPT_KIND)
        result[key] = LEGACY_LINEAR_TICKET_PROMPT_KIND;
      continue;
    }
    if (
      options.legacyIssueKinds &&
      key === 'attachmentPromptContexts' &&
      Array.isArray(child) &&
      child.some(isOtherTrackerSnapshot)
    ) {
      changed = true;
      const kept = child.filter((item) => !isOtherTrackerSnapshot(item));
      if (kept.length > 0)
        result[key] = strip(kept, depth + 1, 'attachment-contexts', options);
      continue;
    }
    const next = TOOL_CONTENT_KEYS.has(key)
      ? child
      : strip(child, depth + 1, childPosition(value, key, position), options);
    if (next !== child) changed = true;
    result[key] = next;
  }
  return changed ? result : value;
}

export function projectControllerHostOnly(
  value: unknown,
  grant?: SessionGrant | null,
  reader: ControllerHostOnlyReader = {},
): unknown {
  const includeVerificationLink =
    grant?.kindAuthenticated === true &&
    grant.rootDeviceId === null &&
    (grant.kind === 'browser' || grant.kind === 'desktop');
  return strip(value, 0, 'other', {
    includeVerificationLink,
    legacyIssueKinds: reader.issueSnapshotKinds !== true,
  });
}
