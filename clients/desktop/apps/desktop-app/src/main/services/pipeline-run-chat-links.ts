import type { RemoteControlPipelineRunChatTurn } from '@canopy/protocol/remote-control/shell';
import type {
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  isArtifactDispatchTool,
  projectAgentArtifactsWithCarry,
  projectPipelineRunTurnLinks,
  type PipelineRunTurnLink,
} from '@canopy/desktop-shared/lib/agent-artifact-projection';
import { logMainProcessError } from '../lib/main-process-logging';
import { readChatTabsFile, readChatTranscript } from '../lib/chat-tabs-reader';
import { readChatScopeCommittedAt } from '../lib/chat-scope-commit-time';
import {
  readCommittedChatScope,
  type CommittedChatScope,
} from '../lib/committed-chat-scope';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { readSessionChatScope } from './session-chat-scope-reads';

export interface PipelineRunChatLinksScope {
  projectId: string;
  worktreeId: string;
}

export interface PipelineRunChatLinksReader {
  listChatTabs(
    scope: PipelineRunChatLinksScope,
  ): Promise<readonly PersistedChatTab[]>;
  readTranscript(
    scope: PipelineRunChatLinksScope,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<readonly PersistedChatMessage[]>;
}

interface ChatLinksEntry {
  fingerprint: string | undefined;
  links: readonly PipelineRunTurnLink[];
}

interface ScopeState {
  built: boolean;
  chats: Map<string, ChatLinksEntry>;
  byExecution: Map<string, RemoteControlPipelineRunChatTurn[]>;
  dirtyAll: boolean;
  dirtyChats: Set<string>;
  queue: Promise<void>;
}

export interface DaemonPipelineRunChatReads {
  readonly committed: (
    scope: PipelineRunChatLinksScope,
  ) => Promise<CommittedChatScope | null>;
  readonly committedAt: (
    scope: PipelineRunChatLinksScope,
  ) => Promise<number | null>;
  readonly load: (scope: PipelineRunChatLinksScope) => Promise<unknown>;
  readonly page: (
    scope: PipelineRunChatLinksScope,
    chatId: string,
    older?: { readonly before: number; readonly transcriptRevision: number },
    signal?: AbortSignal,
  ) => Promise<{
    readonly messages: PersistedChatMessage[];
    readonly before?: number;
    readonly transcriptRevision: number;
  }>;
}

const electronDaemonReads: DaemonPipelineRunChatReads = {
  committed: readCommittedChatScope,
  committedAt: readChatScopeCommittedAt,
  load: ({ projectId, worktreeId }) =>
    readSessionChatScope(projectId, worktreeId, undefined, { askOnce: true }),
  page: async (
    { projectId: workspaceId, worktreeId },
    chatId,
    older,
    signal,
  ) => {
    const [
      { getDesktopCanopyRuntime },
      { desktopChatReader },
      { daemonTranscriptPage },
    ] = await Promise.all([
      import('../canopy-runtime/desktop-runtime-access'),
      import('../canopy-runtime/desktop-runtime-identity'),
      import('../canopy-runtime/daemon-chat-view'),
    ]);
    return daemonTranscriptPage(
      await getDesktopCanopyRuntime().query(
        'core.chat.transcript.page',
        { ...older, scope: { workspaceId, worktreeId, chatId } },
        { caller: desktopChatReader('pipeline-run-chat-links'), signal },
      ),
    );
  },
};

const TRANSCRIPT_READ_ATTEMPTS = 3;

export function createDaemonPipelineRunChatReader(
  reads: DaemonPipelineRunChatReads = electronDaemonReads,
): PipelineRunChatLinksReader {
  return {
    async listChatTabs(scope) {
      let state = await reads.committed(scope);
      if (!state) {
        if ((await reads.committedAt(scope)) === null) return [];
        await reads.load(scope);
        state = await reads.committed(scope);
        if (!state) throw new Error('The chats are not migrated yet');
      }
      return state.tabsFile.tabs;
    },
    async readTranscript(scope, chatId, signal) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const pages: PersistedChatMessage[][] = [];
          let older: Parameters<DaemonPipelineRunChatReads['page']>[2];
          do {
            signal?.throwIfAborted();
            const { messages, before, transcriptRevision } = await reads.page(
              scope,
              chatId,
              older,
              signal,
            );
            if (older && transcriptRevision !== older.transcriptRevision)
              throw new Error('The transcript changed while paging');
            if (older && before !== undefined && before >= older.before)
              throw new Error('The transcript page did not advance');
            pages.push(messages);
            older =
              before === undefined ? undefined : { before, transcriptRevision };
          } while (older);
          return pages.reverse().flat();
        } catch (error) {
          if (signal?.aborted || attempt >= TRANSCRIPT_READ_ATTEMPTS)
            throw error;
        }
      }
    },
  };
}

const daemonChatReader = createDaemonPipelineRunChatReader();

const canonicalChatReader: PipelineRunChatLinksReader = {
  async listChatTabs(scope) {
    if (!isChatStateConstructionAdmitted())
      return daemonChatReader.listChatTabs(scope);
    return (
      await readChatTabsFile(scope.projectId, scope.worktreeId, {
        chatIds: [],
      })
    ).tabs;
  },
  readTranscript(scope, chatId) {
    if (!isChatStateConstructionAdmitted())
      return daemonChatReader.readTranscript(scope, chatId);
    return readChatTranscript(
      scope.projectId,
      scope.worktreeId,
      chatId,
      false,
      {
        hydrateAgentArtifacts: true,
      },
    );
  },
};

function scopeKey(scope: PipelineRunChatLinksScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

function isChatTab(tab: PersistedChatTab): boolean {
  return (tab.kind ?? 'chat') === 'chat';
}

function chatFingerprint(tab: PersistedChatTab): string | undefined {
  const transcript = tab.transcript;
  if (!transcript) return undefined;
  return JSON.stringify([
    transcript.transcriptRevision,
    transcript.committedMessageCount,
    transcript.committedDigest ?? null,
    transcript.messageCount ?? null,
    transcript.hasActiveSidecar,
    tab.agentArtifactCarryByTurn ?? null,
  ]);
}

function attributionMessage(
  message: PersistedChatMessage,
  recognized: Set<string>,
): PersistedChatMessage | undefined {
  const blocks: PersistedChatBlock[] = [];
  for (const block of message.blocks) {
    if (block.type === 'tool_use') {
      if (isArtifactDispatchTool(block.toolName)) {
        recognized.add(block.toolUseId);
        blocks.push(block);
      } else {
        recognized.delete(block.toolUseId);
        blocks.push({ ...block, input: '' });
      }
      continue;
    }
    if (
      block.type === 'tool_result' &&
      !block.isError &&
      recognized.has(block.toolUseId)
    ) {
      blocks.push(block);
    }
  }
  if (message.role !== 'user' && blocks.length === 0) return undefined;
  return { ...message, blocks };
}

export class PipelineRunChatLinksService {
  private readonly scopes = new Map<string, ScopeState>();

  public constructor(
    private readonly reader: PipelineRunChatLinksReader = canonicalChatReader,
  ) {}

  public noteChatsMaterialized(
    scope: PipelineRunChatLinksScope,
    delta:
      | {
          changedTabIds: readonly string[];
          removedTabIds: readonly string[];
        }
      | undefined,
  ): void {
    const state = this.scopes.get(scopeKey(scope));
    if (!state) return;
    if (!delta) {
      state.dirtyAll = true;
      return;
    }
    for (const chatId of delta.changedTabIds) state.dirtyChats.add(chatId);
    for (const chatId of delta.removedTabIds) state.dirtyChats.add(chatId);
  }

  public async chatTurnsFor(
    scope: PipelineRunChatLinksScope,
    executionId: string,
  ): Promise<RemoteControlPipelineRunChatTurn[]> {
    const key = scopeKey(scope);
    let state = this.scopes.get(key);
    if (!state) {
      state = {
        built: false,
        chats: new Map(),
        byExecution: new Map(),
        dirtyAll: true,
        dirtyChats: new Set(),
        queue: Promise.resolve(),
      };
      this.scopes.set(key, state);
    }
    if (this.isDirty(state)) await this.enqueue(scope, state);
    else await state.queue;
    if (!state.built) {
      throw new Error('Pipeline run chat links are unavailable');
    }
    return (state.byExecution.get(executionId) ?? []).map((link) => ({
      ...link,
    }));
  }

  private isDirty(state: ScopeState): boolean {
    return state.dirtyAll || state.dirtyChats.size > 0;
  }

  private enqueue(
    scope: PipelineRunChatLinksScope,
    state: ScopeState,
  ): Promise<void> {
    const run = state.queue.then(() => this.recompute(scope, state));
    state.queue = run.catch(() => undefined);
    return run;
  }

  private async recompute(
    scope: PipelineRunChatLinksScope,
    state: ScopeState,
  ): Promise<void> {
    if (!this.isDirty(state)) return;
    const dirtyAll = state.dirtyAll;
    const dirtyChats = state.dirtyChats;
    state.dirtyAll = false;
    state.dirtyChats = new Set();
    let tabs: readonly PersistedChatTab[];
    try {
      tabs = (await this.reader.listChatTabs(scope)).filter(isChatTab);
    } catch (error) {
      state.dirtyAll ||= dirtyAll;
      dirtyChats.forEach((chatId) => state.dirtyChats.add(chatId));
      throw error;
    }
    const nextChats = new Map<string, ChatLinksEntry>();
    for (const tab of tabs) {
      const previous = state.chats.get(tab.id);
      if (previous && !dirtyAll && !dirtyChats.has(tab.id)) {
        nextChats.set(tab.id, previous);
        continue;
      }
      const fingerprint = chatFingerprint(tab);
      if (
        previous &&
        fingerprint !== undefined &&
        previous.fingerprint === fingerprint
      ) {
        nextChats.set(tab.id, previous);
        continue;
      }
      try {
        nextChats.set(tab.id, {
          fingerprint,
          links: await this.computeChatLinks(scope, tab),
        });
      } catch (error) {
        logMainProcessError(
          'Pipeline run chat links: failed to project chat transcript',
          error,
        );
        if (previous) nextChats.set(tab.id, previous);
        state.dirtyChats.add(tab.id);
      }
    }
    const hadChats = state.chats.size > 0;
    state.chats = nextChats;
    if (tabs.some((tab) => !nextChats.has(tab.id))) {
      state.built = false;
      return;
    }
    const nextByExecution = new Map<
      string,
      RemoteControlPipelineRunChatTurn[]
    >();
    nextChats.forEach((entry, chatId) => {
      for (const link of entry.links) {
        const links = nextByExecution.get(link.executionId) ?? [];
        links.push({
          chatId,
          userMessageId: link.userMessageId,
          relation: link.relation,
        });
        nextByExecution.set(link.executionId, links);
      }
    });
    state.byExecution = nextByExecution;
    state.built = true;
    if (
      hadChats &&
      nextChats.size === 0 &&
      !this.isDirty(state) &&
      this.scopes.get(scopeKey(scope)) === state
    ) {
      this.scopes.delete(scopeKey(scope));
    }
  }

  private async computeChatLinks(
    scope: PipelineRunChatLinksScope,
    tab: PersistedChatTab,
  ): Promise<PipelineRunTurnLink[]> {
    const recognized = new Set<string>();
    const messages: PersistedChatMessage[] = [];
    for (const message of await this.reader.readTranscript(scope, tab.id)) {
      const projected = attributionMessage(message, recognized);
      if (projected) messages.push(projected);
    }
    const projection = projectAgentArtifactsWithCarry(
      messages,
      tab.agentArtifactCarryByTurn,
    );
    const turnOrder = messages
      .filter((message) => message.role === 'user' && !message.hidden)
      .map((message) => message.id);
    return projectPipelineRunTurnLinks(projection, turnOrder, scope);
  }
}

let service: PipelineRunChatLinksService | null = null;

export function getPipelineRunChatLinks(): PipelineRunChatLinksService {
  service ??= new PipelineRunChatLinksService();
  return service;
}
