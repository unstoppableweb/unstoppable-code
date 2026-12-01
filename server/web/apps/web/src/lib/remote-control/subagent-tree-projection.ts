/**
 * Pure projection of Portal chat messages into subagent tree data:
 * managed delegations and native Claude and Codex agents.
 */
import {
  buildSubagentTree,
  isLiveSubagentStatus,
  type ManagedSubagentInput,
  type RemoteControlSubagentRunObservation,
} from '@canopy/agent-transcript';
import { collectRemoteControlNativeSubagentInputs } from '@canopy/agent-transcript/lib/subagent-tree/remote-control-native-inputs';
import {
  isAgentDelegationCardData,
  type AgentDelegationCardData,
} from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type { SubagentRootChatSummary } from '@canopy/ui-app/subagents';
import { isRemoteControlChatPart } from '@/lib/canopy-client/remote-control-chat-validation';
import type {
  RemoteControlChatMessageView,
  RemoteControlChatSummaryEntity,
} from '@/components/remote-control/remote-control-types';
import type {
  RemoteControlManagedDelegationPart,
  RemoteControlSubagentTreeData,
} from '@/components/remote-control/subagents/remote-control-subagent-types';

interface CachedDelegationPart extends Omit<
  RemoteControlManagedDelegationPart,
  'order'
> {
  readonly observedSequence?: number;
}

const delegationPartsByMessage = new WeakMap<
  RemoteControlChatMessageView,
  readonly CachedDelegationPart[]
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : 0;
}

/** Drop the obsolete nested shape; only the compact flat fields are trusted. */
function sanitizedSubBlock(
  candidate: RemoteControlChatPart,
): RemoteControlChatPart {
  if (!isRecord(candidate.data)) return candidate;
  const data = { ...candidate.data };
  delete data['agentSent'];
  return { ...candidate, data };
}

function validSubBlocks(value: unknown): RemoteControlChatPart[] {
  if (!Array.isArray(value)) return [];
  const parts: RemoteControlChatPart[] = [];
  for (const candidate of value) {
    if (isRemoteControlChatPart(candidate))
      parts.push(sanitizedSubBlock(candidate));
  }
  return parts;
}

function inputFromCard(
  card: AgentDelegationCardData,
  rawDelegation: Record<string, unknown>,
): ManagedSubagentInput {
  const runGeneration = positiveInteger(card.runGeneration) ?? 1;
  const sequence = finiteNumber(rawDelegation['sequence']) ?? 0;
  const agentBlockId = rawDelegation['agentBlockId'];
  const createdAt = finiteNumber(rawDelegation['createdAt']);

  // Portal cards omit required persisted-block identity, so mirror the
  // tree-relevant mapping without pretending the card is a full block.
  return {
    delegationId: card.delegationId,
    runGeneration,
    sequence,
    ...(typeof agentBlockId === 'string' ? { agentBlockId } : {}),
    snapshot: card,
    description: card.description,
    prompt: card.prompt,
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function parseMessageDelegationParts(
  message: RemoteControlChatMessageView,
): readonly CachedDelegationPart[] {
  const cached = delegationPartsByMessage.get(message);
  if (cached !== undefined) return cached;

  const found: CachedDelegationPart[] = [];
  const observedAtValue = Date.parse(message.occurredAt);
  const observedAt = Number.isFinite(observedAtValue)
    ? observedAtValue
    : undefined;

  const visitParts = (parts: readonly unknown[]): void => {
    for (const candidate of parts) {
      if (!isRecord(candidate) || candidate['kind'] !== 'agent') continue;
      const data = candidate['data'];
      if (!isRecord(data)) continue;

      const rawDelegation = data['delegation'];
      if (isRecord(rawDelegation) && isAgentDelegationCardData(rawDelegation)) {
        const observedSequence = finiteNumber(rawDelegation['sequence']);
        found.push({
          delegation: rawDelegation,
          input: inputFromCard(rawDelegation, rawDelegation),
          subBlocks: validSubBlocks(data['subBlocks']),
          subBlocksTruncated: data['subBlocksTruncated'] === true,
          omittedSubBlocks: nonNegativeInteger(data['omittedSubBlocks']),
          ...(observedSequence !== undefined ? { observedSequence } : {}),
          ...(observedAt !== undefined ? { observedAt } : {}),
        });
      }

      const nestedParts = validSubBlocks(data['subBlocks']);
      if (nestedParts.length > 0) visitParts(nestedParts);
    }
  };

  if (Array.isArray(message.parts)) visitParts(message.parts);
  delegationPartsByMessage.set(message, found);
  return found;
}

/**
 * Every managed delegation `agent` part in the messages, at any nesting inside
 * `data.subBlocks`, in transcript order. Stringified legacy wire data is never
 * parsed or treated as a card.
 */
export function collectRemoteControlManagedDelegationParts(
  messages: readonly RemoteControlChatMessageView[],
): readonly RemoteControlManagedDelegationPart[] {
  const collected: RemoteControlManagedDelegationPart[] = [];
  for (const message of messages) {
    for (const cached of parseMessageDelegationParts(message)) {
      const order = collected.length;
      const { observedSequence, ...part } = cached;
      collected.push({
        ...part,
        input: { ...part.input, sequence: observedSequence ?? order },
        order,
      });
    }
  }
  return collected;
}

/**
 * Agent cards built from a root chat's Core task rows (cloud only). Cards in
 * the loaded messages win over these; `complete` says the rows are every
 * task of the chat.
 */
export interface RemoteControlSubagentTaskRows {
  readonly parts: readonly {
    readonly parentToolUseId: string | null;
    readonly part: RemoteControlChatPart;
  }[];
  readonly complete: boolean;
}

type NativeInputs = ReturnType<
  typeof collectRemoteControlNativeSubagentInputs
> & {
  /** Node ids whose part came from a task row, not the loaded messages. */
  readonly taskRowNodeIds?: ReadonlySet<string>;
};

/** Loaded native inputs plus the row cards for agents the messages lack. */
function withTaskRowInputs(
  loaded: NativeInputs,
  rows: RemoteControlSubagentTaskRows | undefined,
): NativeInputs {
  if (rows === undefined || rows.parts.length === 0) return loaded;
  const claudeIds = new Set(
    loaded.claudeNative.map((input) => input.toolUseId),
  );
  const codexThreads = new Set(
    loaded.codexNative.flatMap((input) => input.receiverThreadIds),
  );
  const claudeNative = [...loaded.claudeNative];
  const codexNative = [...loaded.codexNative];
  const claudeNativeParts = new Map(loaded.claudeNativeParts);
  const codexNativeParts = new Map(loaded.codexNativeParts);
  let codexRootThreadId = loaded.codexRootThreadId;
  const taskRowNodeIds = new Set<string>();
  for (const row of rows.parts) {
    const read = collectRemoteControlNativeSubagentInputs([
      { parts: [row.part] },
    ]);
    const claude = read.claudeNative.filter(
      (input) => !claudeIds.has(input.toolUseId),
    );
    // A loaded card wins per receiver: a row card keeps only the receivers
    // the loaded messages lack, so none is hidden behind a partial card.
    const codex = read.codexNative.flatMap((input) => {
      const missing = input.receiverThreadIds.filter(
        (thread) => !codexThreads.has(thread),
      );
      if (missing.length === 0) return [];
      return missing.length === input.receiverThreadIds.length
        ? [input]
        : [{ ...input, receiverThreadIds: missing }];
    });
    for (const input of claude) {
      claudeIds.add(input.toolUseId);
      taskRowNodeIds.add(input.toolUseId);
      claudeNative.push(
        input.parentId === null && row.parentToolUseId !== null
          ? { ...input, parentId: row.parentToolUseId }
          : input,
      );
      const part = read.claudeNativeParts.get(input.toolUseId);
      if (part) claudeNativeParts.set(input.toolUseId, part);
    }
    for (const input of codex) {
      for (const thread of input.receiverThreadIds) {
        codexThreads.add(thread);
        taskRowNodeIds.add(thread);
        const part = read.codexNativeParts.get(thread);
        if (part) codexNativeParts.set(thread, part);
      }
      codexNative.push(input);
    }
    if (codex.length > 0) codexRootThreadId ??= read.codexRootThreadId;
  }
  return {
    claudeNative,
    claudeNativeParts,
    codexNative,
    codexNativeParts,
    ...(codexRootThreadId !== undefined ? { codexRootThreadId } : {}),
    taskRowNodeIds,
  };
}

/**
 * Builds a root chat's tree, or null when it has no delegations and no
 * native agents. The tree is partial (complete: false) unless every Core
 * task row of the chat was read.
 */
export function buildRemoteControlSubagentTreeData(
  root: { readonly id: string; readonly title: string },
  messages: readonly RemoteControlChatMessageView[],
  taskRows?: RemoteControlSubagentTaskRows,
): RemoteControlSubagentTreeData | null {
  const parts = collectRemoteControlManagedDelegationParts(messages);
  const {
    claudeNative,
    claudeNativeParts,
    codexNative,
    codexNativeParts,
    codexRootThreadId,
    taskRowNodeIds,
  } = withTaskRowInputs(
    collectRemoteControlNativeSubagentInputs(
      messages.map((message) => {
        const occurredAtMs = Date.parse(message.occurredAt);
        return {
          parts: message.parts,
          ...(Number.isFinite(occurredAtMs) ? { occurredAtMs } : {}),
        };
      }),
    ),
    taskRows,
  );
  if (
    parts.length === 0 &&
    claudeNative.length === 0 &&
    codexNative.length === 0
  )
    return null;

  const partsByDelegationIdMutable = new Map<
    string,
    RemoteControlManagedDelegationPart[]
  >();
  let lastActivityAt: number | undefined;
  for (const part of parts) {
    const existing = partsByDelegationIdMutable.get(part.input.delegationId);
    if (existing) existing.push(part);
    else partsByDelegationIdMutable.set(part.input.delegationId, [part]);
    if (
      part.observedAt !== undefined &&
      (lastActivityAt === undefined || part.observedAt > lastActivityAt)
    ) {
      lastActivityAt = part.observedAt;
    }
  }

  for (const time of [
    ...claudeNative.flatMap((input) => [input.startedAt, input.settledAt]),
    ...codexNative.map((input) => input.occurredAt),
  ]) {
    if (
      time !== undefined &&
      (lastActivityAt === undefined || time > lastActivityAt)
    ) {
      lastActivityAt = time;
    }
  }

  const partsByDelegationId = new Map<
    string,
    readonly RemoteControlManagedDelegationPart[]
  >();
  for (const [delegationId, entries] of partsByDelegationIdMutable) {
    partsByDelegationId.set(delegationId, entries);
  }

  const nativePartsByNodeId = new Map<string, RemoteControlChatPart>();
  for (const [nodeId, part] of [...claudeNativeParts, ...codexNativeParts]) {
    if (isRemoteControlChatPart(part)) nativePartsByNodeId.set(nodeId, part);
  }

  return {
    tree: buildSubagentTree({
      root,
      managed: parts.map((part) => part.input),
      claudeNative,
      codexNative,
      ...(codexRootThreadId !== undefined ? { codexRootThreadId } : {}),
      complete: taskRows?.complete === true && parts.length === 0,
    }),
    partsByDelegationId,
    nativePartsByNodeId,
    ...(taskRowNodeIds !== undefined && taskRowNodeIds.size > 0
      ? { taskRowNodeIds }
      : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  };
}

/**
 * Whether a native agent part's result is its run's answer. As on desktop,
 * an agent with no child rows answers with its result, and one whose child
 * rows carry its prose answers in them. A Core that sends task prose
 * (REG-3095) gives a cloud agent text rows, so its result is never repeated.
 * An older Core sends only tools and nested agents, so a completed task with
 * no text rows still answers with its result; any other task's result is a
 * launch receipt or a stop message.
 */
function resultIsAnswer(
  data: Readonly<Record<string, unknown>>,
  subBlocks: readonly RemoteControlChatPart[],
): boolean {
  if (subBlocks.length === 0) return true;
  return (
    data['taskStatus'] === 'completed' &&
    data['isError'] !== true &&
    !subBlocks.some((sub) => sub.kind === 'text')
  );
}

/** A native agent part as the single run the shared transcript builder reads. */
export function remoteControlNativeRunObservation(
  part: RemoteControlChatPart,
): RemoteControlSubagentRunObservation {
  const data = isRecord(part.data) ? part.data : {};
  const prompt = data['prompt'];
  const result = data['result'];
  const subBlocks = validSubBlocks(data['subBlocks']);
  return {
    runGeneration: 1,
    ...(typeof prompt === 'string' ? { prompt } : {}),
    ...(typeof result === 'string' &&
    result.length > 0 &&
    resultIsAnswer(data, subBlocks)
      ? { finalText: result }
      : {}),
    subBlocks,
    subBlocksTruncated: data['subBlocksTruncated'] === true,
    omittedSubBlocks: nonNegativeInteger(data['omittedSubBlocks']),
  };
}

/** The root chat's display title, matching the chat tab. */
export function remoteControlSubagentRootTitle(
  summary: Pick<RemoteControlChatSummaryEntity, 'title' | 'description'>,
): string {
  const description = summary.description?.trim();
  return description && description.length > 0
    ? description
    : summary.title.trim();
}

/**
 * A root chat's subagent counts from Core's task summaries, for a root whose
 * tree is not loaded. Live counts pending, running and approval-waiting
 * subagents; shells and idle tasks never count.
 */
export interface RemoteControlSubagentRootCounts {
  readonly total: number;
  readonly live: number;
  readonly lastActivityAt?: number;
}

/** A root the tab strip does not show: a closed cloud tab with live work. */
export interface RemoteControlClosedSubagentRoot {
  readonly chatId: string;
  readonly title: string;
}

/**
 * Root picker rows: open worktree chats with a tree or with Core task
 * counts, then closed tabs whose work is still live.
 */
export function remoteControlSubagentRootChats(input: {
  readonly summaries: readonly RemoteControlChatSummaryEntity[];
  readonly treeDataByChatId: ReadonlyMap<string, RemoteControlSubagentTreeData>;
  readonly isTranscriptPending?: (chatId: string) => boolean;
  readonly countsByChatId?: ReadonlyMap<
    string,
    RemoteControlSubagentRootCounts
  >;
  readonly closedRoots?: readonly RemoteControlClosedSubagentRoot[];
}): readonly SubagentRootChatSummary[] {
  const rows: SubagentRootChatSummary[] = [];
  const countedRow = (
    id: string,
    title: string,
  ): SubagentRootChatSummary | undefined => {
    const counts = input.countsByChatId?.get(id);
    if (counts === undefined || counts.total === 0) return undefined;
    return {
      id,
      title,
      total: counts.total,
      live: counts.live,
      ...(counts.lastActivityAt !== undefined
        ? { lastActivityAt: counts.lastActivityAt }
        : {}),
    };
  };
  const treeRow = (
    id: string,
    title: string,
    treeData: RemoteControlSubagentTreeData,
  ): SubagentRootChatSummary => {
    let live = 0;
    for (const node of treeData.tree.nodes.values()) {
      if (isLiveSubagentStatus(node.status)) live += 1;
    }
    return {
      id,
      title,
      total: treeData.tree.nodes.size,
      live,
      ...(treeData.lastActivityAt !== undefined
        ? { lastActivityAt: treeData.lastActivityAt }
        : {}),
    };
  };
  for (const summary of input.summaries) {
    const treeData = input.treeDataByChatId.get(summary.chatId);
    if (!treeData) {
      const counted = countedRow(
        summary.chatId,
        remoteControlSubagentRootTitle(summary),
      );
      if (counted) {
        rows.push(counted);
        continue;
      }
      if (input.isTranscriptPending?.(summary.chatId) === true) {
        rows.push({
          id: summary.chatId,
          title: remoteControlSubagentRootTitle(summary),
          total: 0,
          live: 0,
          loading: true,
        });
      }
      continue;
    }
    rows.push(
      treeRow(
        summary.chatId,
        remoteControlSubagentRootTitle(summary),
        treeData,
      ),
    );
  }
  const listed = new Set(input.summaries.map((summary) => summary.chatId));
  for (const closed of input.closedRoots ?? []) {
    if (listed.has(closed.chatId)) continue;
    listed.add(closed.chatId);
    const treeData = input.treeDataByChatId.get(closed.chatId);
    const row = treeData
      ? treeRow(closed.chatId, closed.title, treeData)
      : (countedRow(closed.chatId, closed.title) ?? {
          id: closed.chatId,
          title: closed.title,
          total: 0,
          live: 0,
        });
    rows.push(row);
  }
  return rows;
}
