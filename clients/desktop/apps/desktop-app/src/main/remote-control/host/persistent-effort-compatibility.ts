import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isRecord } from '../../lib/type-guards';

type Projection = (value: unknown) => unknown;

/** Copy only documented chat metadata containers, never transcript or tool text. */
function field(value: unknown, key: string, project: Projection): unknown {
  if (!isRecord(value) || !(key in value)) return value;
  const projected = project(value[key]);
  return projected === value[key] ? value : { ...value, [key]: projected };
}

function rows(value: unknown, project: Projection): unknown {
  if (!Array.isArray(value)) return value;
  const projected = value.map(project);
  return projected.some((row, index) => row !== value[index])
    ? projected
    : value;
}

function ordinaryLevel(value: unknown): unknown {
  return value === 'persistent' ? 'high' : value;
}

function modelConfig(value: unknown): unknown {
  return field(value, 'thinkingLevel', ordinaryLevel);
}

function chatSettings(value: unknown): unknown {
  return field(
    field(value, 'thinkingLevel', ordinaryLevel),
    'modelConfig',
    modelConfig,
  );
}

function ordinaryAvailability(row: unknown): unknown {
  if (!isRecord(row) || !('codexPersistentAvailable' in row)) return row;
  const ordinary = { ...row };
  delete ordinary.codexPersistentAvailable;
  return ordinary;
}

function catalog(value: unknown): unknown {
  return rows(value, ordinaryAvailability);
}

function runningSession(value: unknown): unknown {
  return field(value, 'turnSettings', chatSettings);
}

function summary(value: unknown): unknown {
  const settings = runningSession(chatSettings(value));
  return field(ordinaryAvailability(settings), 'availableModels', catalog);
}

function tab(value: unknown): unknown {
  return field(chatSettings(value), 'inputDelivery', (ledger) =>
    field(ledger, 'rows', (items) =>
      rows(items, (item) =>
        field(queuedRow(item), 'attempts', (attempts) =>
          rows(attempts, (attempt) =>
            field(attempt, 'payloadSnapshot', queuedRequest),
          ),
        ),
      ),
    ),
  );
}

function tabsFile(value: unknown): unknown {
  return field(value, 'tabs', (tabs) => rows(tabs, tab));
}

function queuedRequest(value: unknown): unknown {
  return field(chatSettings(value), 'turnOverride', chatSettings);
}

function queuedRow(value: unknown): unknown {
  return field(
    field(chatSettings(value), 'request', queuedRequest),
    'payload',
    queuedRequest,
  );
}

function runtime(value: unknown): unknown {
  return field(value, 'queuedMessages', (messages) =>
    rows(messages, queuedRow),
  );
}

function change(value: unknown): unknown {
  if (!isRecord(value)) return value;
  switch (value.type) {
    case 'tab.upserted':
    case 'tab.created':
      return field(value, 'tab', tab);
    case 'tab.metadata_patched':
      return field(value, 'patch', tab);
    case 'runtime.patched':
      return field(value, 'runtime', runtime);
    default:
      return value;
  }
}

export function legacyPersistentEffortProjection(
  channel: string,
  value: unknown,
): unknown {
  switch (channel) {
    case IPC_CHANNELS.desktopSessionSnapshot: {
      const projected = field(value, 'availableModels', catalog);
      return field(
        field(projected, 'chatSummaries', (summaries) =>
          rows(summaries, summary),
        ),
        'standaloneChats',
        (chats) => rows(chats, summary),
      );
    }
    case IPC_CHANNELS.chatActiveSessions:
      return field(value, 'sessions', (sessions) =>
        rows(sessions, runningSession),
      );
    case IPC_CHANNELS.standaloneChatReadArchive:
      return field(value, 'snapshot', (snapshot) =>
        field(snapshot, 'tab', tab),
      );
    case IPC_CHANNELS.standaloneChatResumeArchive:
    case IPC_CHANNELS.archivedContainersReadChat:
    case IPC_CHANNELS.chatResetToPoint:
    case IPC_CHANNELS.chatReadArchive:
    case IPC_CHANNELS.chatRestoreArchive:
    case IPC_CHANNELS.chatSessionImported:
    case IPC_CHANNELS.chatHookTabStarted:
    case IPC_CHANNELS.chatCommand:
      return field(value, 'tab', tab);
    case IPC_CHANNELS.chatLoadTabs:
      return tabsFile(value);
    case IPC_CHANNELS.chatGetState:
      return field(
        field(
          field(value, 'tabsFile', tabsFile),
          'runtimeByChatId',
          (runtimes) =>
            isRecord(runtimes)
              ? Object.fromEntries(
                  Object.entries(runtimes).map(([id, data]) => [
                    id,
                    runtime(data),
                  ]),
                )
              : runtimes,
        ),
        'queue',
        (queue) => rows(queue, queuedRow),
      );
    case IPC_CHANNELS.chatStateChanged:
      return field(value, 'changes', (changes) => rows(changes, change));
    case IPC_CHANNELS.chatQueueGetSnapshot:
      return rows(value, (entry) =>
        field(entry, 'queue', (queue) => rows(queue, queuedRow)),
      );
    case IPC_CHANNELS.chatQueueUpdated:
      return field(value, 'queue', (queue) => rows(queue, queuedRow));
    default:
      return value;
  }
}

export const LEGACY_PERSISTENT_EFFORT_REFUSAL =
  'This chat uses Persistent effort. Update this controller or choose another effort on the paired computer.';

export class LegacyEffortRefusal extends Error {
  constructor() {
    super(LEGACY_PERSISTENT_EFFORT_REFUSAL);
  }
}

export function hasPersistentEffort(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const level = isRecord(value.modelConfig)
    ? (value.modelConfig.thinkingLevel ?? value.thinkingLevel)
    : value.thinkingLevel;
  return level === 'persistent';
}
