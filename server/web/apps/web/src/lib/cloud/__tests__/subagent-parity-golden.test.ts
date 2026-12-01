/**
 * CAN-4051: the cloud half of the subagent parity golden. Each recorded
 * fixture runs through the real cloud path, live (SSE frames through
 * `mapCoreFrame`) and on reload (Core's event log, message and task rows
 * through `cloud-snapshot`), into the Portal subagent tree and transcript
 * projections. Both must equal the committed golden the desktop half checks,
 * and, outside the registered host differences, the desktop projection
 * computed here from the same recording.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Fragment, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildRemoteControlSubagentChatTranscript,
  buildSubagentChatTranscript,
  buildSubagentTree,
  setTranscriptModelResolver,
  type PersistedChatMessage,
  type TranscriptModelResolver,
} from '@canopy/agent-transcript';
import { collectLoadedSubagentInputs } from '@canopy/agent-transcript/lib/subagent-tree/native-inputs';
import {
  applyClaudeTranscriptEvent,
  applyCodexTranscriptEvent,
  createEmptyTranscriptReducerState,
} from '@canopy/agent-transcript/lib/transcript-parser';
import {
  canonicalDesktopTranscript,
  canonicalRemoteControlTranscript,
  canonicalTree,
  toJson,
  toolLabelText,
  type DescribeTool,
} from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/canonical';
import { CLAUDE_PARITY_MODEL } from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/claude-scenario';
import {
  PARITY_FIXTURES,
  type ParityFixture,
} from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/fixtures';
import {
  HOST_DIFFERENCES,
  expectedFor,
  getAt,
  goldenWith,
  setAt,
  type Json,
} from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/golden';
import GOLDEN_FILE from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/golden.json';
import type { CloudRecording } from '@canopy/agent-transcript/lib/subagent-tree/__tests__/parity/recording';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import type { SubagentNode } from '@canopy/ui-shared';
import {
  getToolDisplayInfo,
  getToolFamilyFromName,
} from '@canopy/ui-shared/components';
import type { RemoteControlChatMessageView } from '@/components/remote-control/remote-control-types';
import {
  coreMessageToRemoteControlViews,
  toolActivityBySourceKey,
} from '@/lib/cloud-client/cloud-snapshot';
import { transcriptPageFromWire } from '@/lib/cloud-client/agent-tasks/cloud-subagent-reads';
import {
  buildRemoteControlSubagentTreeData,
  remoteControlNativeRunObservation,
  type RemoteControlSubagentTaskRows,
} from '@/lib/remote-control/subagent-tree-projection';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import {
  createCloudAgentTaskStore,
  toolActivityAgentTasks,
} from '@/lib/cloud-client/agent-tasks/cloud-agent-task-store';
import { agentTaskFoldFromHistory } from '../agent-task-fold';
import { cloudBackgroundTasksFromFold } from '../cloud-background-tasks';
import {
  agentTaskRowParts,
  agentTaskTranscriptPart,
  agentTaskTranscriptTaskIds,
} from '../agent-task-tree-rows';
import {
  createMapperState,
  mapCoreFrame,
  type CloudStreamTarget,
  type MapperState,
} from '../core-event-mapper';
import {
  coreSessionEventToolActivity,
  parseCoreAgentTask,
  parseCoreMessage,
  parseWireFrame,
  type CloudAgentTask,
  type CloudCoreMessage,
  type CloudCoreToolActivity,
} from '../core-wire';

const GOLDEN: Json = toJson(GOLDEN_FILE);
const GOLDEN_PATH = path.resolve(
  __dirname,
  '../../../../../../packages/agent-transcript/src/lib/subagent-tree/__tests__/parity/golden.json',
);
const WORKSPACE = {
  workspaceLocalId: 'parity-workspace',
  worktreeLocalId: 'parity-worktree',
};

const describeTool: DescribeTool = (toolName, input) => ({
  label: toolLabelText(
    renderToStaticMarkup(
      createElement(Fragment, null, getToolDisplayInfo(toolName, input).label),
    ),
  ),
  family: getToolFamilyFromName(toolName, undefined, input),
});

function liveView(
  message: RemoteControlChatMessage,
): RemoteControlChatMessageView {
  return {
    scope: 'worktree',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    ...WORKSPACE,
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    ...(message.parts !== undefined ? { parts: message.parts } : {}),
  };
}

/** The chat as the browser streams it: Core's events as SSE frames. */
function cloudLive(
  root: ParityFixture['root'],
  recording: CloudRecording,
): RemoteControlChatMessageView[] {
  return cloudLiveRun(root, recording).views;
}

function cloudLiveRun(
  root: ParityFixture['root'],
  recording: CloudRecording,
): { views: RemoteControlChatMessageView[]; state: MapperState } {
  const target: CloudStreamTarget = { ...WORKSPACE, chatId: root.id };
  let now = 0;
  let state = createMapperState(() => now);
  const messages = new Map<string, RemoteControlChatMessage>();
  for (const event of recording.events) {
    now = Date.parse(event.occurredAt);
    const data: Record<string, unknown> = { ...event.payload };
    // The client contract strips a root tool frame's source key.
    if (
      (event.type === 'tool.call' || event.type === 'tool.result') &&
      !('taskId' in data)
    )
      delete data.sourceKey;
    const result = mapCoreFrame(
      state,
      target,
      parseWireFrame(event.type, data),
      event.seq,
    );
    state = result.state;
    for (const emitted of result.events)
      messages.set(emitted.message.messageId, emitted.message);
  }
  return { views: [...messages.values()].map(liveView), state };
}

function parsedTask(raw: Readonly<Record<string, unknown>>): CloudAgentTask {
  const parsed = parseCoreAgentTask(raw);
  if (!parsed.ok) throw new Error(parsed.issue);
  return parsed.value;
}

/**
 * The chat as a reload reads it: Core's message rows and durable events,
 * with each spawn call carrying its task rows as the BFF attaches them.
 */
function cloudReload(
  root: ParityFixture['root'],
  recording: CloudRecording,
): RemoteControlChatMessageView[] {
  const { messages, toolActivity } = cloudReloadReads(recording);
  const fold = agentTaskFoldFromHistory({ toolActivity, messages });
  const bySource = toolActivityBySourceKey(toolActivity, messages);
  return messages.flatMap((message) =>
    coreMessageToRemoteControlViews(
      root.id,
      message,
      WORKSPACE,
      message.role === 'ASSISTANT' && message.sourceKey
        ? bySource.get(message.sourceKey)
        : undefined,
      fold,
    ).map((reloaded) => ({ ...reloaded })),
  );
}

/** Core's message rows and durable events, as a reload reads them. */
function cloudReloadReads(recording: CloudRecording): {
  messages: CloudCoreMessage[];
  toolActivity: CloudCoreToolActivity[];
} {
  const messages: CloudCoreMessage[] = recording.messages.map((row) => {
    const parsed = parseCoreMessage(row);
    if (!parsed.ok) throw new Error(parsed.issue);
    return parsed.value;
  });
  const tasks = recording.tasks.map(parsedTask);
  const toolActivity = recording.events.flatMap(
    (event): CloudCoreToolActivity[] => {
      const activity = coreSessionEventToolActivity({
        seq: event.seq,
        type: event.type,
        payload: event.payload,
        ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
        occurredAtMs: Date.parse(event.occurredAt),
      });
      if (activity === undefined) return [];
      if (activity.kind !== 'call') return [activity];
      const spawned = tasks.filter(
        (task) =>
          task.spawnToolCallId === activity.call.toolCallId &&
          task.parentTaskId === (activity.call.taskId ?? null),
      );
      const [first] = spawned;
      if (first === undefined) return [activity];
      return [
        {
          kind: 'call',
          call:
            spawned.length > 1
              ? { ...activity.call, agentTasks: spawned }
              : { ...activity.call, agentTask: first },
        },
      ];
    },
  );
  return { messages, toolActivity };
}

/** Every task row of the chat, as Core's paged task list returns them. */
function taskRows(recording: CloudRecording): RemoteControlSubagentTaskRows {
  return {
    parts: agentTaskRowParts(recording.tasks.map(parsedTask)),
    complete: true,
  };
}

/**
 * A closed tab's chat as the Subagents panel reads it from Core: no loaded
 * messages, the tree from the task list, and each node's chat from its
 * task's own transcript pages.
 */
function cloudTaskReads(
  root: ParityFixture['root'],
  recording: CloudRecording,
): Json {
  const tasks = recording.tasks.map(parsedTask);
  return cloudProjection(root, [], recording, (node) => {
    const task = tasks.find((candidate) =>
      node.kind === 'codex-native'
        ? candidate.native.threadId === node.id
        : candidate.spawnToolCallId === node.id,
    );
    if (task === undefined) return undefined;
    // What the transcript route serves for each task the chat reads, parsed
    // by the same reader the paged chat uses.
    const read = new Set(agentTaskTranscriptTaskIds(tasks, task.taskId));
    const page = transcriptPageFromWire({
      messages: recording.messages.filter((row) => {
        const message = parseCoreMessage(row);
        return (
          message.ok &&
          message.value.taskId !== undefined &&
          read.has(message.value.taskId)
        );
      }),
      events: recording.events.filter(
        (event) => event.taskId !== undefined && read.has(event.taskId),
      ),
    });
    return agentTaskTranscriptPart({
      taskId: task.taskId,
      tasks,
      messages: page.messages,
      toolActivity: page.toolActivity.map((entry) => entry.activity),
      taskErrors: page.taskErrors.map((entry) => entry.error),
    });
  });
}

function cloudProjection(
  root: ParityFixture['root'],
  views: readonly RemoteControlChatMessageView[],
  recording: CloudRecording,
  nodePart?: (node: SubagentNode) => RemoteControlChatPart | undefined,
): Json {
  const treeData = buildRemoteControlSubagentTreeData(
    root,
    views,
    taskRows(recording),
  );
  const tree = treeData?.tree;
  const transcripts: { [nodeId: string]: Json } = {};
  for (const node of tree === undefined
    ? []
    : Array.from(tree.nodes.values())) {
    if (!treeData || !tree) continue;
    const part = nodePart
      ? nodePart(node)
      : treeData.nativePartsByNodeId?.get(node.id);
    transcripts[node.id] = canonicalRemoteControlTranscript(
      buildRemoteControlSubagentChatTranscript({
        tree,
        node,
        runs: part ? [remoteControlNativeRunObservation(part)] : [],
      }).items,
      describeTool,
    );
  }
  return { tree: canonicalTree(tree), transcripts };
}

/**
 * Desktop's projection from the shared reducer, collector and transcript
 * builder, with the background facts desktop's activity store reads from
 * the same recording's task notifications.
 */
function desktopProjection(fixture: ParityFixture): Json {
  let state = createEmptyTranscriptReducerState();
  let id = 0;
  const settled = new Map<string, number>();
  for (const event of fixture.desktopEvents()) {
    if (!('data' in event)) continue;
    const data = event.data;
    const toolUseId = data['tool_use_id'];
    if (
      data['type'] === 'system' &&
      data['subtype'] === 'task_notification' &&
      typeof toolUseId === 'string'
    )
      settled.set(toolUseId, event.at);
    const options = {
      now: event.at,
      createMessageId: (): string => `desktop-${(id += 1)}`,
      childToolLiveness: { kind: 'unknown' as const },
    };
    const inner = data['event'];
    state =
      data['type'] === 'codex' && typeof inner === 'object' && inner !== null
        ? applyCodexTranscriptEvent(state, { ...inner }, options)
        : applyClaudeTranscriptEvent(state, { ...data }, options);
  }
  const messages: PersistedChatMessage[] = state.messages;
  const tree = buildSubagentTree({
    root: fixture.root,
    ...collectLoadedSubagentInputs(messages, {
      backgroundStatusFor: (toolUseId) =>
        settled.has(toolUseId) ? 'completed' : undefined,
      backgroundSettledAtFor: (toolUseId) => settled.get(toolUseId),
      ...(state.agentUsage ? { agentUsage: state.agentUsage } : {}),
    }),
    complete: true,
  });
  const transcripts: { [nodeId: string]: Json } = {};
  for (const node of Array.from(tree.nodes.values()))
    transcripts[node.id] = canonicalDesktopTranscript(
      buildSubagentChatTranscript({ tree, node, rootMessages: messages }).items,
      describeTool,
    );
  return { tree: canonicalTree(tree), transcripts };
}

/** The projection with every registered host difference blanked out. */
function withoutHostDifferences(
  fixture: ParityFixture['name'],
  projection: Json,
): Json {
  let masked = projection;
  for (const difference of HOST_DIFFERENCES)
    if (difference.fixture === fixture)
      masked = setAt(
        masked,
        difference.path,
        `host difference ${difference.finding}`,
      );
  return masked;
}

function goldenFixture(name: ParityFixture['name']): Json {
  const golden = getAt(GOLDEN, [name]);
  if (golden === undefined) throw new Error(`golden.json has no ${name}`);
  return golden;
}

function jsonRecord(value: Json): { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {};
}

const updated: { [fixture: string]: Json } = {};

/** Desktop's model catalog, as far as the recordings name its models. */
function modelResolver(
  label: (model: string) => string,
): TranscriptModelResolver {
  return {
    resolveModelAlias: (model) => model,
    resolveKnownModel: () => undefined,
    resolveRuntimeModel: () => undefined,
    getModelDisplayName: label,
    getModelContextWindow: () => undefined,
  };
}

beforeAll(() => {
  setTranscriptModelResolver(
    modelResolver((model) =>
      model === CLAUDE_PARITY_MODEL.id ? CLAUDE_PARITY_MODEL.label : model,
    ),
  );
});

afterAll(() => {
  setTranscriptModelResolver(modelResolver((model) => model));
});

afterAll(() => {
  if (process.env.PARITY_GOLDEN_UPDATE !== '1') return;
  writeFileSync(
    GOLDEN_PATH,
    `${JSON.stringify({ ...jsonRecord(GOLDEN), ...updated }, null, 2)}\n`,
  );
});

describe('subagent parity golden (CAN-4051), cloud path', () => {
  describe.each(
    PARITY_FIXTURES.map((fixture) => [fixture.name, fixture] as const),
  )('%s', (name, fixture) => {
    const recording = fixture.cloudRecording();

    it('projects the live stream and a reload to the golden tree and transcripts', () => {
      const live = cloudProjection(
        fixture.root,
        cloudLive(fixture.root, recording),
        recording,
      );
      const reload = cloudProjection(
        fixture.root,
        cloudReload(fixture.root, recording),
        recording,
      );
      expect(reload).toEqual(live);
      if (process.env.PARITY_GOLDEN_UPDATE === '1') {
        updated[name] = goldenWith('cloud', name, live, getAt(GOLDEN, [name]));
        return;
      }
      const expected = expectedFor('cloud', name, goldenFixture(name));
      expect(live).toEqual({
        tree: getAt(expected, ['tree']),
        transcripts: getAt(expected, ['transcripts']),
      });
    });

    it('projects a closed tab from Core task reads alone to the same tree and transcripts', () => {
      const live = cloudProjection(
        fixture.root,
        cloudLive(fixture.root, recording),
        recording,
      );
      const taskReads = cloudTaskReads(fixture.root, recording);
      // A receiver's own task transcript holds its rows, so a closed tab's
      // multi-receiver Codex chats read as desktop's do (no finding N).
      const receiverGaps = HOST_DIFFERENCES.filter(
        (difference) =>
          difference.fixture === name && difference.finding === 'N',
      );
      // Desktop's "Error:" row of a failed child is finding L, not this path.
      const withoutErrorRows = (rows: Json | undefined): Json | undefined =>
        Array.isArray(rows)
          ? rows.filter(
              (row) =>
                !(
                  typeof row === 'object' &&
                  row !== null &&
                  !Array.isArray(row) &&
                  row['kind'] === 'text' &&
                  typeof row['text'] === 'string' &&
                  row['text'].startsWith('Error: ')
                ),
            )
          : rows;
      const desktop = desktopProjection(fixture);
      for (const gap of receiverGaps)
        expect(getAt(taskReads, gap.path)).toEqual(
          withoutErrorRows(getAt(desktop, gap.path)),
        );
      const withoutReceiverGaps = (projection: Json): Json =>
        receiverGaps.reduce(
          (masked, gap) => setAt(masked, gap.path, 'receiver chat'),
          projection,
        );
      expect(withoutReceiverGaps(taskReads)).toEqual(withoutReceiverGaps(live));
    });

    it('matches the desktop projection of the same recording outside the registered differences', () => {
      const live = cloudProjection(
        fixture.root,
        cloudLive(fixture.root, recording),
        recording,
      );
      expect(withoutHostDifferences(name, live)).toEqual(
        withoutHostDifferences(name, desktopProjection(fixture)),
      );
    });

    it('expects the background tasks desktop lists, keyed by Core task ids', () => {
      // A background task's id is host-minted: desktop keys it by the tool
      // use that launched it, cloud by Core's task id. Every other field
      // must match the desktop list in the golden.
      const expected = fixture.expectedCloudBackgroundTasks();
      const taskIds = new Set(
        recording.tasks.flatMap((task) =>
          typeof task['taskId'] === 'string' ? [task['taskId']] : [],
        ),
      );
      for (const task of expected) expect(taskIds.has(task.id)).toBe(true);
      expect(
        toJson(expected.map((task) => ({ ...task, id: task.ownerToolUseId }))),
      ).toEqual(getAt(goldenFixture(name), ['backgroundTasks']));
    });

    it('maps Core task rows to the expected background task list (CAN-4050)', () => {
      const byId = (tasks: readonly BackgroundTask[]): BackgroundTask[] =>
        [...tasks].sort((left, right) => left.id.localeCompare(right.id));
      const expected = byId(fixture.expectedCloudBackgroundTasks());
      // Live: the stream's task fold, as the legacy stream publishes it.
      const live = createCloudAgentTaskStore();
      live.publishRows(
        fixture.root.id,
        cloudLiveRun(fixture.root, recording).state.agentTasks.tasks,
      );
      expect(byId(live.chatTasks(fixture.root.id))).toEqual(expected);
      // Reload: the rows a history read attaches to their spawn calls.
      const reload = createCloudAgentTaskStore();
      reload.publish(
        fixture.root.id,
        toolActivityAgentTasks(cloudReloadReads(recording).toolActivity),
      );
      expect(byId(reload.chatTasks(fixture.root.id))).toEqual(expected);
      // The v2 conversation's fold reads the same rows.
      const { messages, toolActivity } = cloudReloadReads(recording);
      expect(
        byId(
          cloudBackgroundTasksFromFold(
            agentTaskFoldFromHistory({ toolActivity, messages }),
          ),
        ),
      ).toEqual(expected);
    });
  });
});
