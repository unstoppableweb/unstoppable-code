import { fromPersistedTab } from '../../../renderer/src/stores/chat/persisted-tabs';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import * as ipcRegistration from '../../ipc/register';
import { registerWindowChatState } from '../../ipc/register-window-chat-state';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  createChatCommandDispatchOptions,
  dispatchChatCommandForLegacyIpc,
} from '../core-chat-command-adapter';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readChatAttachmentPreview,
  type AttachmentPreviewRootCandidate,
} from '../../lib/chat-attachment-preview';
import {
  RemoteControlAttachmentPreviewReplySchema,
  type RemoteControlAttachmentPreviewReply,
} from '@canopy/protocol/remote-control/attachment-preview';
import { serveChatAttachmentPreview } from '../../ipc/chat-attachment-preview-ipc';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  RENDERER_RELAY_SURFACES,
  relayAllows,
} from '../renderer-relay/surface-allowlist';
import {
  transcriptSearchContentKey,
  type TranscriptTurnSummary,
} from '@canopy/agent-transcript/transcript-storage';
import { computeTurnSummary } from '@canopy/desktop-shared/lib/turn-utils';
import type { TurnFileRecord } from '@canopy/protocol/turn-files';
import { CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { setChatScopeSealedStorageForTesting } from '../../lib/chat-scope-file-codec';
import {
  getWorkflowAttachmentStore,
  setWorkflowAttachmentOwnersForTesting,
} from '../../pipeline-editor/workflow-attachments';
import { createWorkflowSealedStorage } from '../../pipeline-editor/workflow-sealed-storage';
import { setWorkflowScopeOwnerSourcesForTesting } from '../../pipeline-editor/workflow-scope-access';
import type * as StopModule from '../daemon-chat-send-launch';
import type {
  ArchivedChatsFile,
  ChatCancelResult,
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatTabsFile,
  ChatToolOutputResponse,
  ChatTranscriptBlocksRequest,
  ChatTranscriptBlocksPage,
  ChatTranscriptContentRequest,
} from '@canopy/desktop-shared/types';
import {
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CanopyStreamCursor,
  type CoreChatTranscriptBlocksPageResult,
  CoreChatContentReadResultSchema,
  CoreChatSendReceiptParamsSchema,
  CoreChatSendReceiptResultSchema,
  CoreChatTranscriptPageResultSchema,
  CoreChatTranscriptBlocksPageResultSchema,
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
} from '@canopy/protocol/canopy-core';
import { IdentifierValidationError } from '../../lib/identifier-validation-error';
import { CanopyClientError } from '@canopy/core-client';
import { createDesktopRuntime } from '../desktop-runtime';
import type {
  ChatAttachmentPreviewRoute,
  ChatScopeGuard,
  DaemonChatReads,
  DaemonChatContentReads,
} from '../daemon-chat-route';
import { ChatVisualReadError } from '../../lib/chat-visual-read-errors';

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.chat.read' as const],
};
const ROUTED_CHAT_READER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main:test',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const],
};
const scope = {
  workspaceId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

describe('canonical send receipt reads', () => {
  const identity = {
    userMessageId: 'user-message',
    fingerprint: 'a'.repeat(64),
  };
  const receipt = {
    commandId: 'original-command',
    revision: 3,
    outcome: 'applied' as const,
    entityId: 'chat-1',
    messageId: 'user-message',
  };

  it('checks grants and local scope before querying any receipt', async () => {
    const port = portFixture();
    const probe = jest.fn().mockResolvedValue({ outcome: 'matched', receipt });
    port.getRemoteControlSendReceipt = probe;
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope, commandId: 'retry-command', identity },
          { caller: { ...caller, grants: [] } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          {
            scope: { ...scope, authorityId: 'remote-core' },
            commandId: 'retry-command',
            identity,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          {
            scope: { ...scope, targetId: 'worker' },
            commandId: 'retry-command',
            identity,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(probe).not.toHaveBeenCalled();
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope, commandId: 'retry-command', identity },
          { caller },
        ),
      ).resolves.toEqual({ outcome: 'matched', receipt });
      expect(probe).toHaveBeenCalledWith({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        commandId: 'retry-command',
        identity: { chatId: 'chat-1', ...identity },
      });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('does not return another chat receipt and omits host fields from matching receipts', async () => {
    const port = portFixture();
    const read = jest.fn().mockResolvedValue({
      ...receipt,
      portalSend: { chatId: 'other-chat', ...identity },
    });
    port.getCommandReceipt = read;
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope, commandId: 'original-command' },
          { caller },
        ),
      ).resolves.toEqual({ outcome: 'conflict' });
      read.mockResolvedValue({
        ...receipt,
        reason: '/local/private',
        portalSend: { chatId: 'chat-1', ...identity },
      });
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope, commandId: 'original-command', identity },
          { caller },
        ),
      ).resolves.toEqual({ outcome: 'matched', receipt });
      read.mockResolvedValue(null);
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope, commandId: 'original-command', identity },
          { caller },
        ),
      ).resolves.toEqual({ outcome: 'missing' });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('rejects malformed identifiers and host paths in the portable contract', () => {
    expect(
      CoreChatSendReceiptParamsSchema.safeParse({
        scope,
        commandId: '/local/command',
        identity,
      }).success,
    ).toBe(false);
    expect(
      CoreChatSendReceiptParamsSchema.safeParse({
        scope,
        commandId: 'command',
        identity: { ...identity, fingerprint: 'invalid' },
      }).success,
    ).toBe(false);
    expect(
      CoreChatSendReceiptResultSchema.safeParse({
        outcome: 'matched',
        receipt: { ...receipt, entityId: '/local/private' },
      }).success,
    ).toBe(false);
    expect(
      CoreChatSendReceiptResultSchema.safeParse({
        outcome: 'matched',
        receipt: { ...receipt, reason: '/local/private' },
      }).success,
    ).toBe(false);
  });
});

const continuationFile: TurnFileRecord = {
  path: '/local/continuation.md',
  state: 'ready',
  evidence: [
    {
      key: 'write-1',
      path: '/local/continuation.md',
      state: 'ready',
      movedFrom: ['/local/draft.md'],
    },
  ],
};

function transcriptTurn(): TranscriptTurnSummary {
  const projection = {
    complete: true,
    summary: computeTurnSummary([]),
    finalMessageIds: ['message-1'],
  };
  return {
    ...projection,
    id: 'turn-1',
    start: 0,
    end: 2,
    outcomes: { blocked: 1, failed: 2, interrupted: 0 },
    deniedToolUseIds: ['denied-tool'],
    files: [{ path: '/local/deliverable.md', state: 'ready' }],
    continuations: {
      first: { ...projection, files: [] },
      second: { ...projection, files: [continuationFile] },
    },
  };
}

function portFixture(): ChatStateCommandPort {
  return {
    getState: jest.fn<Promise<ChatStateSnapshot>, []>(),
    getTranscriptPage: jest.fn().mockResolvedValue({
      messages: [
        {
          id: 'message-1',
          role: 'assistant',
          blocks: [
            { type: 'text', text: '/Users/alice/project/file.ts' },
            { type: 'image', path: '/local/private.png', alt: 'image' },
            { type: 'compaction_info', transcriptPath: '/local/raw.jsonl' },
            { type: 'revert_info', attachmentPath: '/local/revert.md' },
          ],
          timestamp: 1,
          absolutePath: '/local/private',
          attachmentPaths: ['/local/attachment.md'],
          attachmentPromptContexts: [],
        },
        {
          id: 'hidden-1',
          role: 'system',
          blocks: [{ type: 'text', text: 'host orchestration' }],
          timestamp: 2,
          hidden: true,
        },
      ],
      totalMessages: 2,
      transcriptRevision: 2,
      turns: [transcriptTurn()],
    }),
    searchTranscript: jest
      .fn()
      .mockResolvedValue({ matches: [], totalCount: 0 }),
    readToolOutput: jest
      .fn()
      .mockResolvedValue({ text: 'hello', byteLength: 5 }),
    readVisual: jest.fn().mockResolvedValue({
      bytes: Uint8Array.from([0xf0, 0x9f, 0x8c, 0xb2]),
      offset: 0,
      length: 4,
      byteLength: 4,
      sha256: 'a'.repeat(64),
    }),
    command: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  };
}

describe('core chat read adapter', () => {
  const visualReference = {
    version: 1 as const,
    visualId: 'vis_123e4567-e89b-42d3-a456-426614174000',
    artifactId: `sha256-v1-${'a'.repeat(64)}`,
    byteLength: 4,
    sha256: 'a'.repeat(64),
    mediaType: 'text/html' as const,
    title: 'Visual',
    maxHeight: 400,
  };

  it('projects raw visual bytes and maps typed failures without host details', async () => {
    const port = portFixture();
    const visualMock = jest.spyOn(port, 'readVisual');
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const params = {
      scope,
      messageId: 'result',
      toolUseId: 'call',
      reference: visualReference,
      offset: 0,
      limit: 4,
    };
    await expect(
      dispatcher.query('core.chat.visual.read', params, { caller }),
    ).resolves.toMatchObject({ data: '8J+Msg==', length: 4 });
    expect(visualMock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        reference: visualReference,
      }),
      expect.any(AbortSignal),
    );
    for (const [reason, kind, code] of [
      ['not_found', 'not_found', 'core.chat.visual.read.notFound'],
      [
        'invalid_state',
        'failed_precondition',
        'core.chat.visual.read.invalidState',
      ],
    ] as const) {
      jest
        .spyOn(port, 'readVisual')
        .mockRejectedValueOnce(new ChatVisualReadError(reason));
      await expect(
        dispatcher.query('core.chat.visual.read', params, { caller }),
      ).rejects.toMatchObject({ payload: { kind, code } });
    }
    await expect(
      dispatcher.query(
        'core.chat.visual.read',
        {
          ...params,
          limit: 1_048_577,
        },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    jest
      .spyOn(port, 'readVisual')
      .mockRejectedValueOnce(
        Object.assign(
          new Error("EIO: i/o error, read '/Users/someone/visuals/x.html'"),
          { code: 'EIO' },
        ),
      );
    await expect(
      dispatcher.query('core.chat.visual.read', params, { caller }),
    ).rejects.toMatchObject({
      payload: { kind: 'internal', message: 'Chat visual read failed.' },
    });
  });
  it('captures the exact legacy results from all three dispatched service calls', async () => {
    const port = portFixture();
    const searchMock = jest.spyOn(port, 'searchTranscript');
    const toolOutputMock = jest.spyOn(port, 'readToolOutput');
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const page = await dispatcher.queryChatTranscriptPageForLegacyIpc(
      { scope },
      { caller },
    );
    expect(page.legacyResult).toEqual(
      await port.getTranscriptPage({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
      }),
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/private',
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/attachment.md',
    );
    expect(JSON.stringify(page.canonicalResult)).toContain(
      '/Users/alice/project/file.ts',
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/private.png',
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/raw.jsonl',
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/revert.md',
    );
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      'host orchestration',
    );
    expect(page.canonicalResult.messages).toHaveLength(1);
    expect(page.legacyResult.turns?.[0]?.files).toEqual([
      { path: '/local/deliverable.md', state: 'ready' },
    ]);
    expect(page.canonicalResult.turns?.[0]).not.toHaveProperty('files');
    expect(page.legacyResult.turns?.[0]?.outcomes).toEqual({
      blocked: 1,
      failed: 2,
      interrupted: 0,
    });
    expect(page.canonicalResult.turns?.[0]).toHaveProperty('outcomes', {
      blocked: 1,
      failed: 2,
      interrupted: 0,
    });
    expect(page.legacyResult.turns?.[0]?.continuations?.second.files).toEqual([
      continuationFile,
    ]);
    const continuation = {
      complete: true,
      summary: computeTurnSummary([]),
      finalMessageIds: ['message-1'],
    };
    expect(page.canonicalResult.turns?.[0]).toHaveProperty('continuations', {
      first: continuation,
      second: continuation,
    });
    expect(page.legacyResult.turns?.[0]?.deniedToolUseIds).toEqual([
      'denied-tool',
    ]);
    expect(page.canonicalResult.turns?.[0]).toHaveProperty('deniedToolUseIds', [
      'denied-tool',
    ]);
    expect(JSON.stringify(page.canonicalResult)).not.toContain(
      '/local/deliverable.md',
    );
    expect(
      CoreChatTranscriptPageResultSchema.safeParse(page.canonicalResult)
        .success,
    ).toBe(true);
    expect(JSON.stringify(page.canonicalResult)).toContain(
      '/Users/alice/project/file.ts',
    );
    const search = await dispatcher.queryChatTranscriptSearchForLegacyIpc(
      { scope, query: 'hello' },
      { caller },
      'search-1',
    );
    expect(search.legacyResult).toEqual(
      await port.searchTranscript({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        query: 'hello',
        requestId: 'search-1',
      }),
    );
    const reference = {
      version: 1 as const,
      artifactId: `sha256-v1-${'a'.repeat(64)}`,
      sha256: 'a'.repeat(64),
      byteLength: 5,
      encoding: 'utf-8' as const,
      mediaType: 'text/plain' as const,
    };
    const output = await dispatcher.queryChatToolOutputForLegacyIpc(
      {
        scope,
        messageId: 'message-1',
        toolUseId: 'tool-1',
        reference,
        offset: 0,
        limit: 4,
      },
      { caller },
      'output-1',
    );
    expect(output.legacyResult).toEqual(
      await port.readToolOutput({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        messageId: 'message-1',
        toolUseId: 'tool-1',
        reference,
        offset: 0,
        limit: 4,
        requestId: 'output-1',
      }),
    );
    expect(searchMock).toHaveBeenNthCalledWith(
      1,
      {
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        query: 'hello',
        requestId: 'search-1',
      },
      expect.any(AbortSignal),
    );
    expect(toolOutputMock).toHaveBeenNthCalledWith(
      1,
      {
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        messageId: 'message-1',
        toolUseId: 'tool-1',
        reference,
        offset: 0,
        limit: 4,
        requestId: 'output-1',
      },
      expect.any(AbortSignal),
    );
    expect(toolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'output-1' }),
      expect.any(AbortSignal),
    );
  });

  it('refuses revision 2 of a transcript page before any read (CAN-6509)', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope, revision: 2 },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { unsupported: ['revision'], reason: 'unserved' },
        },
      });
      expect(pageRead).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('forwards transcript targets and stream cursors without changing unscoped requests', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const searchRead = jest.spyOn(port, 'searchTranscript');
    const outputRead = jest.spyOn(port, 'readToolOutput');
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const target = {
      kind: 'delegation' as const,
      chatId: 'chat-1',
      delegationId: 'delegation-1',
      runGeneration: 1,
    };
    const reference = {
      version: 1 as const,
      artifactId: `sha256-v1-${'a'.repeat(64)}`,
      sha256: 'a'.repeat(64),
      byteLength: 5,
      encoding: 'utf-8' as const,
      mediaType: 'text/plain' as const,
    };
    try {
      await dispatcher.query(
        'core.chat.transcript.page',
        { scope },
        { caller },
      );
      expect(pageRead).toHaveBeenCalledWith({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
      });

      await dispatcher.query(
        'core.chat.transcript.page',
        { scope, target, cursor: 'transcript-cursor' },
        { caller },
      );
      expect(pageRead).toHaveBeenLastCalledWith({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        target,
        cursor: 'transcript-cursor',
      });

      await dispatcher.query(
        'core.chat.transcript.search',
        { scope, target, query: 'hello' },
        { caller },
      );
      expect(searchRead).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          target,
          query: 'hello',
        }),
        expect.any(AbortSignal),
      );
      expect(typeof searchRead.mock.calls.at(-1)?.[0].requestId).toBe('string');

      await dispatcher.query(
        'core.chat.toolOutput.read',
        {
          scope,
          target,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          reference,
          offset: 0,
          limit: 4,
        },
        { caller },
      );
      expect(outputRead).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          target,
          messageId: 'message-1',
          toolUseId: 'tool-1',
        }),
        expect.any(AbortSignal),
      );
      expect(typeof outputRead.mock.calls.at(-1)?.[0].requestId).toBe('string');
    } finally {
      await dispatcher.shutdown();
    }
  });

  it.each(['page', 'blocks', 'content'] as const)(
    'retains delegation run truncation through the dispatched %s result',
    async (operation) => {
      const port = portFixture();
      const target = {
        kind: 'delegation' as const,
        chatId: 'chat-1',
        delegationId: 'delegation-1',
        runGeneration: 1,
      };
      const page = {
        messages: [],
        totalMessages: 0,
        transcriptRevision: 7,
        runTruncated: true as const,
      };
      const blocks = {
        messageId: 'message-1',
        firstBlockOrdinal: 0,
        blocks: [],
        blockCount: 0,
        transcriptRevision: 7,
        runTruncated: true as const,
      };
      const content = {
        text: 'kept',
        byteLength: 4,
        runTruncated: true as const,
      };
      jest.spyOn(port, 'getTranscriptPage').mockResolvedValue(page);
      port.getTranscriptBlocks = jest.fn().mockResolvedValue(blocks);
      port.readTranscriptContent = jest.fn().mockResolvedValue(content);
      const dispatcher = createDesktopRuntime({
        chatServices: { getPort: () => port },
      });
      try {
        if (operation === 'page') {
          expect(
            await dispatcher.query(
              'core.chat.transcript.page',
              { scope, target },
              { caller },
            ),
          ).toEqual({
            messages: [],
            totalMessages: 0,
            transcriptRevision: 7,
            runTruncated: true,
          });
        } else if (operation === 'blocks') {
          expect(
            await dispatcher.query(
              'core.chat.transcript.blocks.page',
              { scope, target, messageId: 'message-1', limit: 1 },
              { caller },
            ),
          ).toEqual({
            messageId: 'message-1',
            firstBlockOrdinal: 0,
            blocks: [],
            blockCount: 0,
            transcriptRevision: 7,
            runTruncated: true,
          });
        } else {
          expect(
            await dispatcher.query(
              'core.chat.content.read',
              {
                scope,
                target,
                messageId: 'message-1',
                blockOrdinal: 0,
                field: 'text',
                offset: 0,
                limit: 4,
              },
              { caller },
            ),
          ).toEqual({ text: 'kept', byteLength: 4, runTruncated: true });
        }
      } finally {
        await dispatcher.shutdown();
      }
    },
  );

  it('reads content and paged blocks through their optional host capabilities', async () => {
    const port = portFixture();
    const content = { text: 'user-authored excerpt', byteLength: 21 };
    const userTextBlock = Object.assign(
      {
        type: 'text' as const,
        text: 'Please open /Users/alice/project/file.ts',
      },
      {
        attachmentPath: '/local/attachment.md',
        attachmentPaths: ['/local/second-attachment.md'],
        metadata: {
          source: 'preserved',
          attachmentPromptContexts: [
            { absolutePath: '/local/nested-prompt-context.json' },
          ],
        },
      },
    );
    const blocksPage: ChatTranscriptBlocksPage = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [
        userTextBlock,
        { type: 'image', path: '/local/private.png', alt: 'image' },
        {
          type: 'compaction_info',
          timestamp: 1,
          provider: 'claude',
          interfaceMode: 'canopy',
          summary: 'summary',
          transcriptPath: '/local/raw.jsonl',
        },
        {
          type: 'file_references',
          references: [
            { displayPath: 'notes.md', absolutePath: '/local/notes.md' },
          ],
        },
        {
          type: 'revert_info',
          timestamp: 1,
          revertedFromMessageId: 'user-message-1',
          revertedFromTimestamp: 0,
          files: [],
          totalInsertions: 0,
          totalDeletions: 0,
          attachmentPath: '/local/revert.md',
        },
      ],
      blockCount: 5,
      nextBlockOrdinal: 5,
      cursor: 'next-block-page',
      transcriptRevision: 2,
    };
    const readContent = jest
      .fn<
        Promise<ChatToolOutputResponse>,
        [ChatTranscriptContentRequest, AbortSignal?]
      >()
      .mockResolvedValue(content);
    const readBlocks = jest
      .fn<
        Promise<ChatTranscriptBlocksPage>,
        [ChatTranscriptBlocksRequest, AbortSignal?]
      >()
      .mockResolvedValue(blocksPage);
    port.readTranscriptContent = readContent;
    port.getTranscriptBlocks = readBlocks;
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const target = { kind: 'primary' as const, chatId: 'chat-1' };
    try {
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          {
            scope,
            standaloneHistory: true,
            target,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            fieldSource: 'logical',
            offset: 0,
            limit: 21,
          },
          { caller },
        ),
      ).resolves.toEqual(content);
      expect(readContent).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          standaloneHistory: true,
          target,
          messageId: 'message-1',
          blockOrdinal: 0,
          field: 'text',
          fieldSource: 'logical',
          offset: 0,
          limit: 21,
        }),
        expect.any(AbortSignal),
      );
      expect(typeof readContent.mock.calls[0]?.[0].requestId).toBe('string');

      const blocksResult = await dispatcher.query(
        'core.chat.transcript.blocks.page',
        {
          scope,
          archivedContainerId: 'worktree-1',
          target,
          messageId: 'message-1',
          cursor: 'block-cursor',
          limit: 5,
        },
        { caller },
      );
      expect(readBlocks).toHaveBeenCalledWith(
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          archivedContainerId: 'worktree-1',
          target,
          messageId: 'message-1',
          cursor: 'block-cursor',
          limit: 5,
        },
        expect.any(AbortSignal),
      );
      if (!('blocks' in blocksResult))
        throw new Error('Expected raw block page');
      expect(blocksResult.blocks).toEqual([
        {
          type: 'text',
          text: 'Please open /Users/alice/project/file.ts',
          metadata: { source: 'preserved' },
        },
        { type: 'image', alt: 'image' },
        {
          type: 'compaction_info',
          timestamp: 1,
          provider: 'claude',
          interfaceMode: 'canopy',
          summary: 'summary',
        },
        { type: 'file_references', references: [{ displayPath: 'notes.md' }] },
        {
          type: 'revert_info',
          timestamp: 1,
          revertedFromMessageId: 'user-message-1',
          revertedFromTimestamp: 0,
          files: [],
          totalInsertions: 0,
          totalDeletions: 0,
        },
      ]);
      expect(JSON.stringify(blocksResult)).not.toContain('/local/');
      expect(
        CoreChatTranscriptBlocksPageResultSchema.safeParse(blocksResult)
          .success,
      ).toBe(true);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('rejects malformed portable content results', async () => {
    const port = portFixture();
    port.readTranscriptContent = jest
      .fn()
      .mockResolvedValue({ text: 'valid text', byteLength: -1 });
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          {
            scope,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            offset: 0,
            limit: 8,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
      expect(
        CoreChatContentReadResultSchema.safeParse({
          text: 'valid text',
          byteLength: -1,
        }).success,
      ).toBe(false);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('fails closed when the host does not implement content or block reads', async () => {
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => portFixture() },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          {
            scope,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            offset: 0,
            limit: 8,
          },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { scope, messageId: 'message-1', limit: 8 },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('keeps the new transcript reads local and behind core.chat.read', async () => {
    const port = portFixture();
    const readContent = jest
      .fn<
        Promise<ChatToolOutputResponse>,
        [ChatTranscriptContentRequest, AbortSignal?]
      >()
      .mockResolvedValue({ text: 'snippet', byteLength: 7 });
    const readBlocks = jest
      .fn<
        Promise<ChatTranscriptBlocksPage>,
        [ChatTranscriptBlocksRequest, AbortSignal?]
      >()
      .mockResolvedValue({
        messageId: 'message-1',
        firstBlockOrdinal: 0,
        blocks: [],
        blockCount: 0,
        transcriptRevision: 2,
      });
    port.readTranscriptContent = readContent;
    port.getTranscriptBlocks = readBlocks;
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const contentParams = {
      scope,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'text' as const,
      offset: 0,
      limit: 8,
    };
    const blocksParams = { scope, messageId: 'message-1', limit: 8 };
    try {
      for (const [name, params] of [
        ['core.chat.content.read', contentParams],
        ['core.chat.transcript.blocks.page', blocksParams],
      ] as const) {
        await expect(
          dispatcher.query(name, params, {
            caller: { ...caller, grants: [] },
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'permission_denied' },
        });
      }
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          { ...contentParams, scope: { ...scope, authorityId: 'remote-core' } },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { ...blocksParams, scope: { ...scope, targetId: 'remote-worker' } },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(readContent).not.toHaveBeenCalled();
      expect(readBlocks).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it.each([
    ['Unknown child stream', 'not_found'],
    ['Stale transcript stream cursor', 'failed_precondition'],
  ])(
    'classifies child transcript page error %s as %s',
    async (message, kind) => {
      const port = portFixture();
      jest
        .spyOn(port, 'getTranscriptPage')
        .mockRejectedValue(new Error(message));
      const dispatcher = createDesktopRuntime({
        chatServices: { getPort: () => port },
      });
      try {
        await expect(
          dispatcher.query(
            'core.chat.transcript.page',
            {
              scope,
              target: {
                kind: 'delegation',
                chatId: 'chat-1',
                delegationId: 'delegation-1',
                runGeneration: 1,
              },
              cursor: 'cursor',
            },
            { caller },
          ),
        ).rejects.toMatchObject({ payload: { kind } });
      } finally {
        await dispatcher.shutdown();
      }
    },
  );

  it('names a stale child page cursor with its own code', async () => {
    const port = portFixture();
    jest
      .spyOn(port, 'getTranscriptPage')
      .mockRejectedValue(new Error('Stale transcript stream cursor'));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          {
            scope,
            target: {
              kind: 'delegation',
              chatId: 'chat-1',
              delegationId: 'delegation-1',
              runGeneration: 1,
            },
            cursor: 'cursor',
          },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.chat.transcript.page.staleCursor',
        },
      });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('refuses a child page too large for the renderer relay', async () => {
    const port = portFixture();
    jest.spyOn(port, 'getTranscriptPage').mockResolvedValue({
      messages: [
        {
          id: 'row',
          role: 'assistant',
          timestamp: 1,
          blocks: [{ type: 'text', text: 'x'.repeat(1_000_000) }],
        },
      ],
      totalMessages: 1,
      transcriptRevision: 1,
    });
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          {
            scope,
            target: {
              kind: 'delegation',
              chatId: 'chat-1',
              delegationId: 'delegation-1',
              runGeneration: 1,
            },
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it.each([
    ['Unknown child stream', 'not_found'],
    ['Transcript message not found', 'not_found'],
    ['Invalid transcript block range', 'invalid_argument'],
    ['Stale transcript blocks cursor', 'failed_precondition'],
  ])('classifies block page error %s as %s', async (message, kind) => {
    const port = portFixture();
    port.getTranscriptBlocks = jest.fn().mockRejectedValue(new Error(message));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { scope, messageId: 'message-1', cursor: 'cursor', limit: 8 },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind } });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it.each([
    'Invalid tool output range',
    'Tool output offset splits a UTF-8 character',
    'Tool output offset splits a UTF-16 code unit',
  ])(
    'classifies content range error %s as invalid_argument',
    async (message) => {
      const port = portFixture();
      port.readTranscriptContent = jest
        .fn()
        .mockRejectedValue(new Error(message));
      const dispatcher = createDesktopRuntime({
        chatServices: { getPort: () => port },
      });
      try {
        await expect(
          dispatcher.query(
            'core.chat.content.read',
            {
              scope,
              messageId: 'message-1',
              blockOrdinal: 0,
              field: 'text',
              offset: 1_000_000,
              limit: 16,
            },
            { caller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      } finally {
        await dispatcher.shutdown();
      }
    },
  );

  it('classifies a transcript content field without a stored body as not found', async () => {
    const port = portFixture();
    port.readTranscriptContent = jest
      .fn()
      .mockRejectedValue(
        new Error('Transcript field has no stored body for this row'),
      );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          {
            scope,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            offset: 0,
            limit: 8,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('rejects absent services and foreign authorities before reading', async () => {
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => null },
    });
    await expect(
      dispatcher.queryChatTranscriptPageForLegacyIpc({ scope }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      dispatcher.queryChatTranscriptPageForLegacyIpc(
        { scope: { ...scope, authorityId: 'remote' } },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
  });

  it('reports service identifier failures as invalid arguments', async () => {
    const port = portFixture();
    jest
      .spyOn(port, 'getTranscriptPage')
      .mockRejectedValue(new IdentifierValidationError('Invalid chatId'));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    await expect(
      dispatcher.queryChatTranscriptPageForLegacyIpc({ scope }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });

  it.each([
    ['Unknown chat: chat-1', 'not_found'],
    ['Standalone archive not found', 'not_found'],
    ['Invalid transcript page cursor', 'invalid_argument'],
    ['Unknown transcript turn', 'invalid_argument'],
    ['Invalid turn page cursor', 'invalid_argument'],
    ["Couldn't load messages.", 'internal'],
  ])('classifies page service error %s as %s', async (message, kind) => {
    const port = portFixture();
    const cause = new Error(message);
    jest.spyOn(port, 'getTranscriptPage').mockRejectedValue(cause);
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    await expect(
      dispatcher.queryChatTranscriptPageForLegacyIpc({ scope }, { caller }),
    ).rejects.toMatchObject({ payload: { kind }, runtimeCause: cause });
  });

  it('classifies an unknown chat in search as not found', async () => {
    const port = portFixture();
    jest
      .spyOn(port, 'searchTranscript')
      .mockRejectedValue(new Error('Unknown chat: chat-1'));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    await expect(
      dispatcher.queryChatTranscriptSearchForLegacyIpc(
        { scope, query: 'hello' },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });

  it('classifies an unknown chat in a canonical tool-output read as not found', async () => {
    const port = portFixture();
    jest
      .spyOn(port, 'readToolOutput')
      .mockRejectedValue(new Error('Unknown chat: chat-1'));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    await expect(
      dispatcher.query(
        'core.chat.toolOutput.read',
        {
          scope,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          reference: {
            version: 1,
            artifactId: `sha256-v1-${'a'.repeat(64)}`,
            sha256: 'a'.repeat(64),
            byteLength: 5,
            encoding: 'utf-8',
            mediaType: 'text/plain',
          },
          offset: 0,
          limit: 4,
        },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });

  it('aborts a running search through the dispatcher signal', async () => {
    const port = portFixture();
    let observed: AbortSignal | undefined;
    jest
      .spyOn(port, 'searchTranscript')
      .mockImplementation((_request, signal) => {
        observed = signal;
        return new Promise(() => undefined);
      });
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const controller = new AbortController();
    const pending = dispatcher.queryChatTranscriptSearchForLegacyIpc(
      { scope, query: 'hello' },
      { caller, signal: controller.signal },
      'search-1',
    );
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(observed?.aborted).toBe(true);
  });

  it('keeps the backend result when cancellation races with tool-output completion', async () => {
    const port = portFixture();
    let observed: AbortSignal | undefined;
    let release: (() => void) | undefined;
    jest
      .spyOn(port, 'readToolOutput')
      .mockImplementation((_request, signal) => {
        observed = signal;
        return new Promise((resolve) => {
          release = (): void => resolve({ text: 'hello', byteLength: 5 });
        });
      });
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const controller = new AbortController();
    const pending = dispatcher.queryChatToolOutputForLegacyIpc(
      {
        scope,
        messageId: 'message-1',
        toolUseId: 'tool-1',
        reference: {
          version: 1,
          artifactId: `sha256-v1-${'a'.repeat(64)}`,
          sha256: 'a'.repeat(64),
          byteLength: 5,
          encoding: 'utf-8',
          mediaType: 'text/plain',
        },
        offset: 0,
        limit: 4,
      },
      { caller, signal: controller.signal },
      'output-1',
    );
    let settled = false;
    const outcome = pending.then(
      () => {
        settled = true;
        return 'resolved';
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    await Promise.resolve();
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release?.();
    await expect(outcome).resolves.toBe('resolved');
    await expect(pending).resolves.toEqual({
      canonicalResult: { text: 'hello', byteLength: 5 },
      legacyResult: { text: 'hello', byteLength: 5 },
    });
    expect(observed?.aborted).toBe(true);
  });

  it('keeps the backend error when cancellation races with tool-output failure', async () => {
    const port = portFixture();
    const backendError = new Error('backend read failed');
    backendError.name = 'AbortError';
    let rejectRead: ((error: Error) => void) | undefined;
    jest.spyOn(port, 'readToolOutput').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    const controller = new AbortController();
    const pending = dispatcher.queryChatToolOutputForLegacyIpc(
      {
        scope,
        messageId: 'message-1',
        toolUseId: 'tool-1',
        reference: {
          version: 1,
          artifactId: `sha256-v1-${'a'.repeat(64)}`,
          sha256: 'a'.repeat(64),
          byteLength: 5,
          encoding: 'utf-8',
          mediaType: 'text/plain',
        },
        offset: 0,
        limit: 4,
      },
      { caller, signal: controller.signal },
      'output-1',
    );
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    rejectRead?.(backendError);
    await expect(outcome).resolves.toBe(backendError);
  });
});

describe('bounded block projection regression', () => {
  async function read(
    blocks: unknown[],
    first = 0,
    limit = 512,
  ): Promise<{
    result: CoreChatTranscriptBlocksPageResult;
    probe: jest.Mock<
      Promise<ChatTranscriptBlocksPage>,
      [ChatTranscriptBlocksRequest]
    >;
  }> {
    const port = portFixture();
    const probe = jest.fn(
      (
        request: ChatTranscriptBlocksRequest,
      ): Promise<ChatTranscriptBlocksPage> => {
        const start =
          request.cursor === undefined
            ? (request.firstBlockOrdinal ?? 0)
            : Number(request.cursor.split(':')[0]);
        const selected = blocks.slice(start, start + request.limit);
        const end = start + selected.length;
        return Promise.resolve({
          messageId: request.messageId,
          firstBlockOrdinal: start,
          blocks: selected as ChatTranscriptBlocksPage['blocks'],
          blockCount: blocks.length,
          transcriptRevision: 7,
          ...(end < blocks.length
            ? { nextBlockOrdinal: end, cursor: `${end}:` + 'c'.repeat(2040) }
            : {}),
        });
      },
    );
    port.getTranscriptBlocks = probe;
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      const result = await dispatcher.query(
        'core.chat.transcript.blocks.page',
        {
          scope,
          messageId: 'm'.repeat(512),
          projection: 'bounded-v1',
          firstBlockOrdinal: first,
          limit,
        },
        { caller },
      );
      return { result, probe };
    } finally {
      await dispatcher.shutdown();
    }
  }

  it('turns a giant body and stored fields into readable previews with no storage or host metadata', async () => {
    const { result, probe } = await read([
      {
        type: 'tool_result',
        output: 'x'.repeat(900000),
        outputRef: { path: '/local/body' },
        toolUseId: 'tool',
        absolutePath: '/local/secret',
      },
      { type: 'text', text: 'short', textRef: { path: '/local/text' } },
    ]);
    expect(result).toMatchObject({
      projection: 'bounded-v1',
      firstBlockOrdinal: 0,
      entries: [
        {
          kind: 'preview',
          ordinal: 0,
          block: {
            type: 'tool_result',
            output: 'x'.repeat(4000),
            toolUseId: 'tool',
          },
          omittedFields: ['output'],
        },
        {
          kind: 'preview',
          ordinal: 1,
          block: { type: 'text', text: 'short' },
          omittedFields: ['text'],
        },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/Ref|local|truncated/);
    expect(probe.mock.calls.every(([request]) => request.limit <= 16)).toBe(
      true,
    );
  });

  it('stops before metadata overflow without an ordinal gap and fits the real relay reply shape', async () => {
    const { result } = await read(
      Array.from({ length: 8 }, () => ({
        type: 'text',
        text: 'ok',
        metadata: '"\\\n'.repeat(40000),
      })),
    );
    expect(result).toMatchObject({
      projection: 'bounded-v1',
      entries: [{ ordinal: 0 }, { ordinal: 1 }, { ordinal: 2 }],
      nextBlockOrdinal: 3,
    });
    expect(result.cursor).toMatch(/^3:/);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      786432,
    );
    expect(
      Buffer.byteLength(JSON.stringify({ ok: true, value: result })),
    ).toBeLessThanOrEqual(1048576);
  });

  it('returns unsupported and tooLarge notices and permits an empty true end', async () => {
    const { result } = await read([
      { type: 'image', path: '/local/file' },
      { type: 'text', text: 'ok', metadata: 'z'.repeat(800000) },
    ]);
    expect(result).toMatchObject({
      projection: 'bounded-v1',
      entries: [
        {
          kind: 'notice',
          ordinal: 0,
          reason: 'unsupported',
          blockType: 'image',
        },
      ],
      nextBlockOrdinal: 1,
    });
    const { result: oversized } = await read([
      { type: 'text', text: 'ok', metadata: 'z'.repeat(800000) },
    ]);
    expect(oversized).toMatchObject({
      entries: [{ kind: 'notice', ordinal: 0, reason: 'tooLarge' }],
    });
    const { result: end } = await read([], 0);
    expect(end).toEqual({
      projection: 'bounded-v1',
      messageId: 'm'.repeat(512),
      firstBlockOrdinal: 0,
      entries: [],
      blockCount: 0,
      transcriptRevision: 7,
    });
  });

  it('gives stale block cursors the stable code', async () => {
    const port = portFixture();
    port.getTranscriptBlocks = jest
      .fn()
      .mockRejectedValue(new Error('Stale transcript blocks cursor'));
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          {
            scope,
            messageId: 'row',
            limit: 1,
            cursor: 'bad',
            projection: 'bounded-v1',
          },
          { caller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.chat.transcript.blocks.page.staleCursor',
        },
      });
    } finally {
      await dispatcher.shutdown();
    }
  });
});

describe('chat scope lifecycle stays off the renderer relay (CAN-9176)', () => {
  const operations = Object.keys(CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS);

  // CAN-6995: core.chat.scope.workflowArchive joined the ten.
  it('covers all eleven scope operations', () => {
    expect(operations).toHaveLength(11);
  });

  // A relay built with its own `allows` override still drops admin methods,
  // so the admin prefix keeps them off both relay paths (CAN-9176 S15).
  it.each(operations)('%s is a host-only admin method', (method) => {
    expect(isAdminMethod(method)).toBe(true);
  });

  it.each(operations)(
    'no renderer surface relays %s in any access mode',
    (method) => {
      for (const mode of [
        'authority',
        'replica',
        'delegated-execution',
        'read-only',
        'owner',
      ] as const)
        for (const kind of ['query', 'instruction', 'stream'] as const)
          for (const surface of RENDERER_RELAY_SURFACES)
            expect({
              surface,
              mode,
              kind,
              relayed: relayAllows(surface, kind, method, mode),
            }).toEqual({
              surface,
              mode,
              kind,
              relayed: false,
            });
    },
  );
});

describe('chat attachment previews for paired phones (PM 262)', () => {
  const PNG = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  let base: string;
  let root: string;
  let outside: string;
  let files: Record<string, string>;
  let records: Map<string, readonly string[]>;

  beforeEach(async () => {
    // A real folder: the read resolves links and checks file identity.
    base = await realpath(await mkdtemp(join(tmpdir(), 'attachment-preview-')));
    root = join(base, 'attachments');
    outside = join(base, 'elsewhere');
    await mkdir(root);
    await mkdir(outside);
    files = {
      picture: join(root, 'picture.png'),
      gif: join(root, 'animation.gif'),
      secret: join(outside, 'secret.png'),
      link: join(root, 'link.png'),
      swapped: join(root, 'swapped.png'),
      traversal: join(root, '..', 'elsewhere', 'secret.png'),
      text: join(root, 'notes.txt'),
      disguised: join(root, 'disguised.png'),
      large: join(root, 'large.png'),
      gone: join(root, 'gone.png'),
      folder: join(root, 'folder.png'),
    };
    await writeFile(files.picture, PNG);
    await writeFile(files.gif, Buffer.from('GIF89a-frames'));
    await writeFile(files.secret, PNG);
    await symlink(files.secret, files.link);
    await writeFile(files.swapped, PNG);
    await writeFile(files.text, 'plain text');
    await writeFile(files.disguised, Buffer.from('<svg></svg>'));
    await writeFile(files.large, PNG);
    await truncate(files.large, CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES + 1);
    await mkdir(files.folder);
    records = new Map([
      [
        'chat-1/message-1',
        [
          ...Object.values(files),
          // Listed, but outside the folders: refused alike whether or not
          // the file exists, so the read never tells which.
          join(outside, 'secret.png'),
          join(outside, 'absent.png'),
          '/etc/hosts',
        ],
      ],
      ['chat-1/assistant-only', []],
    ]);
    cold = false;
    gate = undefined;
    diagnostics = [];
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  let cold: boolean;
  let gate: Promise<void> | undefined;
  let diagnostics: Array<[string, string]>;

  function previewRuntime(
    options: {
      roots?: () => readonly { anchor: string; root: string }[];
      excluded?: () => readonly string[];
      desktopFolders?: boolean;
      screen?: 'shown' | 'hidden' | 'unavailable';
      // CAN-9199: the agent host route for the preview read.
      previewRoute?: ChatAttachmentPreviewRoute;
    } = {},
  ): ReturnType<typeof createDesktopRuntime> {
    const port = portFixture();
    port.readMessageAttachmentPaths = jest.fn(async (request) => {
      await gate;
      if (cold) return { kind: 'unavailable' as const };
      const attachmentPaths =
        records.get(
          `${request.projectId}/${request.worktreeId}/${request.chatId}/${request.messageId}`,
        ) ??
        (request.projectId === scope.workspaceId &&
        request.worktreeId === scope.worktreeId
          ? records.get(`${request.chatId}/${request.messageId}`)
          : undefined);
      return attachmentPaths === undefined
        ? { kind: 'read' as const }
        : { kind: 'read' as const, attachmentPaths };
    });
    return createDesktopRuntime({
      chatServices: {
        getPort: () => port,
        // Without desktopFolders, controlled folders: every scope's is
        // `root` (a wrong project still misses by its record).
        ...(options.desktopFolders
          ? {}
          : {
              attachmentRoots: () =>
                options.roots?.() ?? [{ anchor: base, root }],
              excludedAttachmentRoots: () => options.excluded?.() ?? [],
            }),
        diagnoseAttachmentPreview: (stage, code) => {
          diagnostics.push([stage, code]);
        },
        // Without a screen, the desktop's own secret view (isolated store).
        ...(options.screen === undefined
          ? {}
          : {
              screenAttachmentPreview: (
                bytes: Uint8Array,
                paths: readonly string[],
              ): Promise<'shown' | 'hidden' | 'unavailable'> => {
                screened.push({ bytes: bytes.byteLength, paths });
                return Promise.resolve(options.screen ?? 'shown');
              },
            }),
      },
      ...(options.previewRoute && {
        chatAttachmentPreviewRoute: options.previewRoute,
      }),
    });
  }

  let screened: Array<{ bytes: number; paths: readonly string[] }> = [];

  function reply(
    dispatcher: ReturnType<typeof createDesktopRuntime>,
    request: Record<string, unknown>,
    session: {
      peer?: string;
      stillAllowed?: () => boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<RemoteControlAttachmentPreviewReply> {
    return serveChatAttachmentPreview(
      {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        messageId: 'message-1',
        ...request,
      },
      (params, signal) =>
        dispatcher.query('core.chat.attachmentPreview.read', params, {
          caller,
          signal,
        }),
      {
        // A tracked bridge of a paired phone, as the IPC handler passes it.
        bridge: {
          peer: session.peer ?? 'phone-1',
          stillAllowed: session.stillAllowed ?? ((): boolean => true),
        },
        signal: session.signal ?? new AbortController().signal,
      },
    );
  }

  it('serves a recorded sealed picture only to the local window of its selected owner', async () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(base, 'data');
    const workflowScope = {
      ...scope,
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'wf-0b5f1d2e-7a64-4c1e-9d3a-2f8e6b4c1a90',
    };
    const desktopCaller = {
      ...caller,
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      interfaceKind: 'desktop' as const,
    };
    let personal = true;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve({ kind: 'personal' }),
      selectedOwner: () =>
        Promise.resolve(
          personal
            ? { kind: 'personal' }
            : {
                kind: 'organization',
                organizationId: '6e20ec28-4080-4a6f-b8c8-236654fa4783',
              },
        ),
    });
    setWorkflowAttachmentOwnersForTesting(() => Promise.resolve('personal'));
    setChatScopeSealedStorageForTesting(
      createWorkflowSealedStorage({
        keysFilePath: join(base, 'workflow-keys.bin'),
        encryption: {
          assertCanRead: () => undefined,
          assertCanWrite: () => undefined,
          encrypt: (value) => Buffer.from(value, 'utf8'),
          decrypt: (value) => value.toString('utf8'),
        },
      }),
    );
    const dispatcher = previewRuntime({ screen: 'shown' });
    try {
      const store = getWorkflowAttachmentStore();
      const saved = await store.importBytes(workflowScope.worktreeId, {
        filename: 'diagram.png',
        bytes: PNG,
      });
      const path = store.blobPath(workflowScope.worktreeId, saved.name);
      const request = { scope: workflowScope, messageId: 'message-1', path };
      records.set(
        `${workflowScope.workspaceId}/${workflowScope.worktreeId}/${workflowScope.chatId}/message-1`,
        [path],
      );
      await expect(
        dispatcher.query('core.chat.attachmentPreview.read', request, {
          caller: desktopCaller,
        }),
      ).resolves.toEqual({
        mediaType: 'image/png',
        data: Buffer.from(PNG).toString('base64'),
        byteLength: PNG.byteLength,
      });
      const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
      const jfif = await store.importBytes(workflowScope.worktreeId, {
        filename: 'diagram.jfif',
        bytes: jpeg,
      });
      await expect(
        store.readMetadata(workflowScope.worktreeId, jfif.name),
      ).resolves.toMatchObject({ mimeType: 'application/octet-stream' });
      const jpegPath = store.blobPath(workflowScope.worktreeId, jfif.name);
      records.set(
        `${workflowScope.workspaceId}/${workflowScope.worktreeId}/${workflowScope.chatId}/message-1`,
        [path, jpegPath],
      );
      await expect(
        dispatcher.query(
          'core.chat.attachmentPreview.read',
          { ...request, path: jpegPath },
          { caller: desktopCaller },
        ),
      ).resolves.toEqual({
        mediaType: 'image/jpeg',
        data: Buffer.from(jpeg).toString('base64'),
        byteLength: jpeg.byteLength,
      });
      await expect(
        dispatcher.query(
          'core.chat.attachmentPreview.read',
          { ...request, messageId: 'unlisted' },
          { caller: desktopCaller },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.attachmentPreview.read.notAttachment' },
      });
      await expect(
        reply(dispatcher, {
          projectId: workflowScope.workspaceId,
          worktreeId: workflowScope.worktreeId,
          path,
        }),
      ).resolves.toEqual({ ok: false, reason: 'refused' });
      // CAN-9199: with chats on the daemon, a sealed workflow picture stays
      // with main's owner-checked store: the local window still gets it, the
      // daemon is never asked, and a Remote Control bridge stays refused.
      const daemonBytes = jest.fn();
      const routed = previewRuntime({
        screen: 'shown',
        previewRoute: { route: () => 'daemon', daemon: daemonBytes },
      });
      try {
        await expect(
          routed.query('core.chat.attachmentPreview.read', request, {
            caller: desktopCaller,
          }),
        ).resolves.toEqual({
          mediaType: 'image/png',
          data: Buffer.from(PNG).toString('base64'),
          byteLength: PNG.byteLength,
        });
        await expect(
          reply(routed, {
            projectId: workflowScope.workspaceId,
            worktreeId: workflowScope.worktreeId,
            path,
          }),
        ).resolves.toEqual({ ok: false, reason: 'refused' });
        await expect(
          routed.query('core.chat.attachmentPreview.read', request, {
            caller: {
              ...desktopCaller,
              principalId: 'remote-device:phone-1',
              clientInstanceId: 'remote-bridge:3',
            },
          }),
        ).rejects.toMatchObject({
          payload: { code: 'core.chat.attachmentPreview.read.refused' },
        });
        expect(daemonBytes).not.toHaveBeenCalled();
      } finally {
        await routed.shutdown();
      }
      personal = false;
      await expect(
        dispatcher.query('core.chat.attachmentPreview.read', request, {
          caller: desktopCaller,
        }),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.attachmentPreview.read.refused' },
      });
    } finally {
      await dispatcher.shutdown();
      setChatScopeSealedStorageForTesting(null);
      setWorkflowAttachmentOwnersForTesting(null);
      setWorkflowScopeOwnerSourcesForTesting(null);
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
    }
  });

  it('keeps the attachment preview read off every renderer relay surface and access mode (PM 262)', () => {
    const method = 'core.chat.attachmentPreview.read';
    for (const mode of [
      'authority',
      'replica',
      'delegated-execution',
      'read-only',
      'owner',
    ] as const)
      for (const kind of ['query', 'instruction', 'stream'] as const) {
        expect(INTERFACE_RELAY_ALLOWLIST[mode][kind]).not.toContain(method);
        for (const surface of RENDERER_RELAY_SURFACES)
          expect(relayAllows(surface, kind, method, mode)).toBe(false);
      }
    // A sibling chat read stays on the main surface: the exclusion is this
    // operation's alone.
    expect(relayAllows('main', 'query', 'core.chat.content.read')).toBe(true);
    expect(
      relayAllows('main', 'query', 'core.chat.content.read', 'read-only'),
    ).toBe(true);
  });

  it('refuses a sender without a tracked bridge, or whose pairing guard cannot answer, before any lookup (PM 262)', async () => {
    const read = jest.fn(
      (): Promise<never> => Promise.reject(new Error('not reached')),
    );
    const request = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      messageId: 'message-1',
      path: files.picture,
    };
    const signal = new AbortController().signal;
    // The local renderer or any other window: no tracked bridge.
    await expect(
      serveChatAttachmentPreview(request, read, { bridge: null, signal }),
    ).resolves.toEqual({ ok: false, reason: 'refused' });
    // Not even a malformed request is looked at without a bridge.
    await expect(
      serveChatAttachmentPreview({}, read, { bridge: null, signal }),
    ).resolves.toEqual({ ok: false, reason: 'refused' });
    // A bridge whose pairing guard throws: indeterminate, refused.
    await expect(
      serveChatAttachmentPreview(request, read, {
        bridge: {
          peer: 'phone-1',
          stillAllowed: (): boolean => {
            throw new Error('indeterminate');
          },
        },
        signal,
      }),
    ).resolves.toEqual({ ok: false, reason: 'refused' });
    // A bridge whose pairing is already gone: nothing is read.
    await expect(
      serveChatAttachmentPreview(request, read, {
        bridge: { peer: 'phone-1', stillAllowed: (): boolean => false },
        signal,
      }),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(read).not.toHaveBeenCalled();
  });

  it('serves a picture the message lists and refuses everything else with a typed reason', async () => {
    const dispatcher = previewRuntime();
    try {
      const served = await reply(dispatcher, { path: files.picture });
      expect(served).toEqual({
        ok: true,
        mediaType: 'image/png',
        data: Buffer.from(PNG).toString('base64'),
        byteLength: PNG.byteLength,
      });
      expect(RemoteControlAttachmentPreviewReplySchema.parse(served)).toEqual(
        served,
      );
      expect(await reply(dispatcher, { path: files.gif })).toMatchObject({
        ok: true,
        mediaType: 'image/gif',
      });

      const refusals: Array<[Record<string, unknown>, string]> = [
        // A real picture the message does not list.
        [{ path: join(root, 'other.png') }, 'not-attachment'],
        [{ path: '/etc/passwd' }, 'not-attachment'],
        // Listed, but outside the scope's folders: one reason, existing or
        // not, a picture or not.
        [{ path: join(outside, 'secret.png') }, 'refused'],
        [{ path: join(outside, 'absent.png') }, 'refused'],
        [{ path: '/etc/hosts' }, 'refused'],
        // The listed path, spelled differently, is not the listed path.
        [{ path: `${root}/./picture.png` }, 'not-attachment'],
        // A wrong chat, message, project or worktree.
        [{ chatId: 'chat-2', path: files.picture }, 'not-attachment'],
        [{ messageId: 'message-2', path: files.picture }, 'not-attachment'],
        [
          { messageId: 'assistant-only', path: files.picture },
          'not-attachment',
        ],
        [{ projectId: 'project-2', path: files.picture }, 'not-attachment'],
        [{ worktreeId: 'worktree-2', path: files.picture }, 'not-attachment'],
        // Listed, but a link out of the attachment folder, a path that
        // climbs out of it, or a directory.
        [{ path: files.link }, 'refused'],
        [{ path: files.traversal }, 'refused'],
        [{ path: files.folder }, 'refused'],
        // Listed, but not a picture, by name or by signature.
        [{ path: files.text }, 'unsupported-type'],
        [{ path: files.disguised }, 'unsupported-type'],
        [{ path: files.large }, 'too-large'],
        [{ path: files.gone }, 'missing'],
        // Malformed requests.
        [{ path: files.picture, extra: true }, 'invalid-request'],
        [{ path: 'relative.png', chatId: 'Chat 1' }, 'invalid-request'],
        [{ path: `${files.picture}\0` }, 'invalid-request'],
      ];
      for (const [request, reason] of refusals)
        expect([request, await reply(dispatcher, request)]).toEqual([
          request,
          { ok: false, reason },
        ]);

      // A listed file replaced by a link to another file is refused.
      await rm(files.swapped);
      await symlink(files.secret, files.swapped);
      expect(await reply(dispatcher, { path: files.swapped })).toEqual({
        ok: false,
        reason: 'refused',
      });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('answers unavailable for a cold scope, and diagnoses a failed folder by stage only (PM 262)', async () => {
    cold = true;
    let dispatcher = previewRuntime();
    try {
      expect(await reply(dispatcher, { path: files.picture })).toEqual({
        ok: false,
        reason: 'unavailable',
      });
    } finally {
      await dispatcher.shutdown();
    }
    cold = false;
    dispatcher = previewRuntime({
      roots: () => {
        throw new Error(`cannot resolve ${root}`);
      },
    });
    try {
      expect(await reply(dispatcher, { path: files.picture })).toEqual({
        ok: false,
        reason: 'refused',
      });
      expect(diagnostics).toEqual([['attachment-root', 'resolve-failed']]);
      expect(JSON.stringify(diagnostics)).not.toContain(base);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('never answers a revoked or ended session with the picture, and bounds reads per phone (PM 262)', async () => {
    const dispatcher = previewRuntime();
    try {
      // Ended before the read: nothing is read.
      const ended = new AbortController();
      ended.abort();
      expect(
        await reply(
          dispatcher,
          { path: files.picture },
          { signal: ended.signal },
        ),
      ).toEqual({ ok: false, reason: 'unavailable' });

      // Ended while the record is read: the read stops, no picture.
      let open = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const ending = new AbortController();
      const cancelled = reply(
        dispatcher,
        { path: files.picture },
        { signal: ending.signal },
      );
      ending.abort();
      open();
      expect(await cancelled).toEqual({ ok: false, reason: 'unavailable' });

      // Pairing revoked while the file is read: the reply carries no bytes.
      let paired = true;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const revoked = reply(
        dispatcher,
        { path: files.picture },
        { stillAllowed: () => paired },
      );
      paired = false;
      open();
      expect(await revoked).toEqual({ ok: false, reason: 'unavailable' });

      // Two reads in flight per phone; a third is answered at once, and
      // another phone is not held up.
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const first = reply(dispatcher, { path: files.picture });
      const second = reply(dispatcher, { path: files.gif });
      expect(await reply(dispatcher, { path: files.picture })).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      const otherPhone = reply(
        dispatcher,
        { path: files.picture },
        { peer: 'phone-2' },
      );
      open();
      expect(await first).toMatchObject({ ok: true });
      expect(await second).toMatchObject({ ok: true });
      expect(await otherPhone).toMatchObject({ ok: true });
      // Released: the phone reads again.
      gate = undefined;
      expect(await reply(dispatcher, { path: files.picture })).toMatchObject({
        ok: true,
      });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('never serves a file in the folder every Bot shares, even inside an allowed folder (PM 262)', async () => {
    // A Work Entry folder that happens to hold the shared Bot folder: its
    // own pictures are served, the shared folder's are refused.
    const shared = join(root, 'bots-shared');
    await mkdir(shared);
    const sharedPicture = join(shared, 'bot.png');
    await writeFile(sharedPicture, PNG);
    records.set('chat-1/message-1', [files.picture, sharedPicture]);
    const dispatcher = previewRuntime({ excluded: () => [shared] });
    try {
      expect(await reply(dispatcher, { path: files.picture })).toMatchObject({
        ok: true,
        mediaType: 'image/png',
      });
      expect(await reply(dispatcher, { path: sharedPicture })).toEqual({
        ok: false,
        reason: 'refused',
      });
      // A listed link inside the scope's folder into the shared one.
      const link = join(root, 'to-shared.png');
      await symlink(sharedPicture, link);
      records.set('chat-1/message-1', [link]);
      expect(await reply(dispatcher, { path: link })).toEqual({
        ok: false,
        reason: 'refused',
      });
    } finally {
      await dispatcher.shutdown();
    }
    // Without the shared folder's location nothing is served.
    records.set('chat-1/message-1', [files.picture]);
    const unknown = previewRuntime({
      excluded: () => {
        throw new Error('no app data folder');
      },
    });
    try {
      expect(await reply(unknown, { path: files.picture })).toEqual({
        ok: false,
        reason: 'refused',
      });
      expect(diagnostics).toContainEqual([
        'attachment-root',
        'exclusion-resolve-failed',
      ]);
    } finally {
      await unknown.shutdown();
    }
  });

  it("refuses Bot, Orchestrator and Cowork previews from the desktop's own folders and serves a worktree's (PM 262)", async () => {
    // The desktop's real folder resolution, under a synthetic data folder.
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(base, 'data');
    try {
      const {
        resolveAgentAttachmentsDirCandidates,
        resolveAttachmentPreviewRoots,
        sharedBotAttachmentsDirCandidates,
      } = await import('../../lib/agent-attachments');
      const shared = sharedBotAttachmentsDirCandidates()[0];
      const worktree = resolveAgentAttachmentsDirCandidates(
        scope.workspaceId,
        scope.worktreeId,
      )[0];
      if (!shared || !worktree) throw new Error('No attachment folders');
      expect(shared.startsWith(join(base, 'data'))).toBe(true);
      expect(worktree.startsWith(join(base, 'data'))).toBe(true);
      const customBot = 'bot--01hzzzzzzzzzzzzzzzzzzzzzzz';
      // The default Bot sends into the shared Orchestrator-home folder, a
      // custom Bot into its own home (CAN-7410); previews get no folder for
      // either.
      expect(
        resolveAgentAttachmentsDirCandidates('app-advisor', 'main'),
      ).toEqual(sharedBotAttachmentsDirCandidates());
      const customBotFolders = resolveAgentAttachmentsDirCandidates(
        customBot,
        'main',
      );
      expect(customBotFolders.length).toBeGreaterThan(0);
      for (const folder of customBotFolders) {
        expect(sharedBotAttachmentsDirCandidates()).not.toContain(folder);
        expect(folder.startsWith(join(base, 'data'))).toBe(true);
      }
      for (const projectId of ['app-advisor', customBot])
        expect(resolveAttachmentPreviewRoots(projectId, 'main')).toEqual([]);
      // Cowork Work Entries of one workspace share its registered folder,
      // so they get no preview folder either; sends keep theirs.
      const { registerWorkspaceTypes } =
        await import('../../lib/workspace-registry');
      const cowork = 'cowork-workspace';
      registerWorkspaceTypes(new Map([[cowork, 'cowork']]));
      expect(resolveAttachmentPreviewRoots(cowork, 'entry-1')).toEqual([]);
      expect(resolveAttachmentPreviewRoots('standalone-chat', 'main')).toEqual(
        [],
      );
      await mkdir(shared, { recursive: true });
      await mkdir(worktree, { recursive: true });
      const botPicture = join(shared, 'bot.png');
      const worktreePicture = join(worktree, 'picture.png');
      await writeFile(botPicture, PNG);
      await writeFile(worktreePicture, PNG);
      records.set('chat-1/message-1', [worktreePicture, botPicture]);
      for (const projectId of ['app-advisor', customBot])
        records.set(`${projectId}/main/chat-1/message-1`, [botPicture]);
      records.set(`${cowork}/main/chat-1/message-1`, [worktreePicture]);

      const dispatcher = previewRuntime({ desktopFolders: true });
      try {
        expect(
          await reply(dispatcher, { path: worktreePicture }),
        ).toMatchObject({ ok: true, mediaType: 'image/png' });
        // A worktree message listing the shared folder's file.
        expect(await reply(dispatcher, { path: botPicture })).toEqual({
          ok: false,
          reason: 'refused',
        });
        // A Cowork entry is refused before its record, loaded or cold.
        for (const isCold of [false, true]) {
          cold = isCold;
          expect(
            await reply(dispatcher, {
              projectId: cowork,
              worktreeId: 'main',
              path: worktreePicture,
            }),
          ).toEqual({ ok: false, reason: 'refused' });
        }
        cold = false;
        for (const projectId of ['app-advisor', customBot]) {
          expect(
            await reply(dispatcher, {
              projectId,
              worktreeId: 'main',
              path: botPicture,
            }),
          ).toEqual({ ok: false, reason: 'refused' });
          // Refused before the record: a cold Bot scope reads the same.
          cold = true;
          expect(
            await reply(dispatcher, {
              projectId,
              worktreeId: 'main',
              path: botPicture,
            }),
          ).toEqual({ ok: false, reason: 'refused' });
          cold = false;
        }
      } finally {
        await dispatcher.shutdown();
      }
    } finally {
      const { registerWorkspaceTypes } =
        await import('../../lib/workspace-registry');
      registerWorkspaceTypes(new Map());
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
    }
  });

  it('serves only from folders proven under their trusted parent, and tells an absent one from a failed one (PM 262, CAN-8364)', async () => {
    const outcome = async (
      roots: () => readonly { anchor: string; root: string }[],
      excluded: () => readonly string[] = () => [],
    ): Promise<{
      reply: RemoteControlAttachmentPreviewReply;
      seen: string[];
    }> => {
      diagnostics = [];
      const dispatcher = previewRuntime({ roots, excluded });
      try {
        const answer = await reply(dispatcher, { path: files.picture });
        return {
          reply: answer,
          seen: diagnostics.map(([stage, code]) => `${stage}:${code}`),
        };
      } finally {
        await dispatcher.shutdown();
      }
    };
    const served = { ok: true, mediaType: 'image/png' };
    const refused = { ok: false, reason: 'refused' };
    // Proven: the folder is a real directory under its parent.
    expect(await outcome(() => [{ anchor: base, root }])).toMatchObject({
      reply: served,
      seen: [],
    });
    // An absent optional candidate (another brand's folder) is skipped
    // quietly; the scope's other folder still serves.
    expect(
      await outcome(() => [
        { anchor: base, root: join(base, 'other-brand', 'attachments') },
        { anchor: join(base, 'gone'), root: join(base, 'gone', 'attachments') },
        { anchor: base, root },
      ]),
    ).toMatchObject({ reply: served, seen: [] });
    // A folder that is not under its parent, or not a validatable form.
    expect(await outcome(() => [{ anchor: outside, root }])).toEqual({
      reply: refused,
      seen: ['attachment-root:outside-parent'],
    });
    expect(
      await outcome(() => [
        { anchor: 'relative', root: 'relative/attachments' },
      ]),
    ).toEqual({ reply: refused, seen: ['attachment-root:unvalidated-form'] });
    // A folder reached through a link from its parent is untrusted, even
    // when the link lands on the same folder.
    const linkedParent = join(base, 'linked-parent');
    await mkdir(linkedParent);
    await symlink(base, join(linkedParent, 'via'));
    expect(
      await outcome(() => [
        {
          anchor: linkedParent,
          root: join(linkedParent, 'via', 'attachments'),
        },
      ]),
    ).toEqual({ reply: refused, seen: ['attachment-root:untrusted-folder'] });
    // A folder that fails to resolve for a reason other than being absent
    // refuses the read, with its code and no path; so does an excluded one.
    const locked = join(base, 'locked');
    await mkdir(join(locked, 'attachments'), { recursive: true });
    await chmod(locked, 0o000);
    try {
      expect(
        await outcome(() => [
          { anchor: locked, root: join(locked, 'attachments') },
          { anchor: base, root },
        ]),
      ).toEqual({ reply: refused, seen: ['attachment-root:EACCES'] });
      expect(
        await outcome(
          () => [{ anchor: base, root }],
          () => [join(locked, 'attachments')],
        ),
      ).toEqual({ reply: refused, seen: ['excluded-root:EACCES'] });
    } finally {
      await chmod(locked, 0o755);
    }
    expect(diagnostics.join(' ')).not.toContain(base);
    // An absent excluded folder holds nothing.
    expect(
      await outcome(
        () => [{ anchor: base, root }],
        () => [join(base, 'no-bots')],
      ),
    ).toMatchObject({ reply: served, seen: [] });
  });

  it('refuses a listed file replaced between its check and its open (PM 262, CAN-8364)', async () => {
    const replacement = join(root, 'replacement.png');
    await writeFile(replacement, PNG);
    const sources = {
      attachmentPaths: (): Promise<readonly string[]> =>
        Promise.resolve([files.picture]),
      attachmentRoots: (): readonly AttachmentPreviewRootCandidate[] => [
        { anchor: base, root },
      ],
    };
    const target = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      messageId: 'message-1',
      path: files.picture,
    };
    // Untouched, it is served.
    await expect(
      readChatAttachmentPreview(sources, target),
    ).resolves.toMatchObject({ mediaType: 'image/png' });
    // Another regular file renamed over it after its identity was taken:
    // the open's own checks see a regular file inside the folder, and the
    // descriptor's identity refuses it.
    await expect(
      readChatAttachmentPreview(sources, target, {
        afterLeafCheck: () => rename(replacement, files.picture),
      }),
    ).rejects.toMatchObject({ reason: 'refused' });
  });

  it("proves the selected file's parent before telling whether the file exists (PM 262, CAN-8364)", async () => {
    // Inside the proven folder: a real subfolder, a link out of it, a
    // locked one and a missing one.
    const real = join(root, 'real');
    const linked = join(root, 'linked');
    const locked = join(root, 'locked');
    await mkdir(real);
    await mkdir(locked);
    await writeFile(join(real, 'inner.png'), PNG);
    await writeFile(join(locked, 'inner.png'), PNG);
    await symlink(outside, linked);
    const listed = {
      inner: join(real, 'inner.png'),
      innerGone: join(real, 'gone.png'),
      linkedPresent: join(linked, 'secret.png'),
      linkedAbsent: join(linked, 'absent.png'),
      lockedPresent: join(locked, 'inner.png'),
      lockedAbsent: join(locked, 'absent.png'),
      noParent: join(root, 'no-folder', 'absent.png'),
      notNormal: `${real}/../picture.png`,
    };
    records.set('chat-1/message-1', Object.values(listed));
    const dispatcher = previewRuntime();
    const refused = { ok: false, reason: 'refused' };
    try {
      // A proven parent: the file is served, or told missing.
      expect(await reply(dispatcher, { path: listed.inner })).toMatchObject({
        ok: true,
        mediaType: 'image/png',
      });
      expect(await reply(dispatcher, { path: listed.innerGone })).toEqual({
        ok: false,
        reason: 'missing',
      });
      // An untrusted (a link) or indeterminate (locked, absent) parent is
      // refused alike whether or not the file exists.
      await chmod(locked, 0o000);
      for (const path of [
        listed.linkedPresent,
        listed.linkedAbsent,
        listed.lockedPresent,
        listed.lockedAbsent,
        listed.noParent,
        listed.notNormal,
      ])
        expect(await reply(dispatcher, { path })).toEqual(refused);
    } finally {
      await chmod(locked, 0o755);
      await dispatcher.shutdown();
    }

    // A parent replaced after the file was opened is refused too.
    const sources = {
      attachmentPaths: (): Promise<readonly string[]> =>
        Promise.resolve([listed.inner]),
      attachmentRoots: (): readonly AttachmentPreviewRootCandidate[] => [
        { anchor: base, root },
      ],
    };
    const target = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      messageId: 'message-1',
      path: listed.inner,
    };
    await expect(
      readChatAttachmentPreview(sources, target, {
        afterOpen: async () => {
          await rename(real, join(root, 'real-before'));
          await mkdir(real);
          await writeFile(listed.inner, PNG);
        },
      }),
    ).rejects.toMatchObject({ reason: 'refused' });
  });

  it('screens a picture like the scoped file read: refused when it holds a stored secret, unavailable when that cannot be told (PM 262, CAN-8364)', async () => {
    for (const [screen, expected] of [
      ['shown', { ok: true, mediaType: 'image/png' }],
      ['hidden', { ok: false, reason: 'refused' }],
      ['unavailable', { ok: false, reason: 'unavailable' }],
    ] as const) {
      screened = [];
      const dispatcher = previewRuntime({ screen });
      try {
        expect(await reply(dispatcher, { path: files.picture })).toMatchObject(
          expected,
        );
        // The picture's bytes and its listed path, as file:read-content
        // screens an image it shows.
        expect(screened).toEqual([
          { bytes: PNG.byteLength, paths: [files.picture] },
        ]);
      } finally {
        await dispatcher.shutdown();
      }
    }
  });

  it('serves only paths the scoped file read reaches through the folder (PM 262, CAN-8364)', async () => {
    await mkdir(join(root, '.git'));
    await writeFile(join(root, '.git', 'inside.png'), PNG);
    await writeFile(join(root, 'C:drive.png'), PNG);
    await writeFile(join(root, 'back\\slash.png'), PNG);
    records.set('chat-1/message-1', [
      join(root, '.git', 'inside.png'),
      join(root, 'C:drive.png'),
      join(root, 'back\\slash.png'),
    ]);
    const dispatcher = previewRuntime();
    try {
      for (const path of records.get('chat-1/message-1') ?? [])
        expect(await reply(dispatcher, { path })).toEqual({
          ok: false,
          reason: 'refused',
        });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('bounds attachment previews in flight across every phone (PM 262)', async () => {
    const dispatcher = previewRuntime();
    try {
      let open = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const held = Promise.all(
        ['phone-1', 'phone-2', 'phone-3', 'phone-4'].map((peer) =>
          reply(dispatcher, { path: files.picture }, { peer }),
        ),
      );
      try {
        // A fifth, from another phone, is answered at once.
        expect(
          await reply(dispatcher, { path: files.picture }, { peer: 'phone-5' }),
        ).toEqual({ ok: false, reason: 'unavailable' });
        await expect(
          dispatcher.query(
            'core.chat.attachmentPreview.read',
            { scope, messageId: 'message-1', path: files.picture },
            { caller },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
      } finally {
        open();
        await held;
      }
      for (const result of await held)
        expect(result).toMatchObject({ ok: true });
      gate = undefined;
      expect(
        await reply(dispatcher, { path: files.picture }, { peer: 'phone-5' }),
      ).toMatchObject({ ok: true });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('holds one four-read limit across in-process and daemon-route previews (CAN-9199)', async () => {
    const inProcessReads = previewRuntime();
    const held: Array<() => void> = [];
    const daemonBytes = jest.fn(
      (
        _params,
        attempt: { markReached(): void },
      ): Promise<CanopyQueryResult<'core.chat.attachmentPreview.bytes'>> => {
        attempt.markReached();
        return new Promise((resolve) =>
          held.push(() =>
            resolve({
              mediaType: 'image/png',
              data: Buffer.from(PNG).toString('base64'),
              byteLength: PNG.byteLength,
            }),
          ),
        );
      },
    );
    const routed = previewRuntime({
      screen: 'shown',
      previewRoute: { route: () => 'daemon', daemon: daemonBytes },
    });
    const bridge = {
      ...caller,
      principalId: 'remote-device:phone-9',
      clientInstanceId: 'remote-bridge:9',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop' as const,
    };
    const request = { scope, messageId: 'message-1', path: files.picture };
    try {
      let open = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      // Two in-process reads wait on the record, two daemon-route reads on
      // the daemon: four in all.
      const inFlight = [
        reply(inProcessReads, { path: files.picture }, { peer: 'phone-1' }),
        reply(inProcessReads, { path: files.picture }, { peer: 'phone-2' }),
        routed.query('core.chat.attachmentPreview.read', request, {
          caller: bridge,
        }),
        routed.query('core.chat.attachmentPreview.read', request, {
          caller: { ...bridge, clientInstanceId: 'remote-bridge:10' },
        }),
      ];
      try {
        while (held.length < 2)
          await new Promise((resolve) => setTimeout(resolve, 5));
        // A fifth, on either path, is answered at once.
        expect(
          await reply(
            inProcessReads,
            { path: files.picture },
            { peer: 'phone-3' },
          ),
        ).toEqual({ ok: false, reason: 'unavailable' });
        await expect(
          routed.query('core.chat.attachmentPreview.read', request, {
            caller: { ...bridge, clientInstanceId: 'remote-bridge:11' },
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(daemonBytes).toHaveBeenCalledTimes(2);
      } finally {
        open();
        for (const done of held.splice(0)) done();
        await Promise.allSettled(inFlight);
      }
      gate = undefined;
      // Every slot comes back once the reads end.
      expect(
        await reply(
          inProcessReads,
          { path: files.picture },
          { peer: 'phone-3' },
        ),
      ).toMatchObject({ ok: true });
    } finally {
      await inProcessReads.shutdown();
      await routed.shutdown();
    }
  });

  it('refuses a caller without the chat read grant before reading', async () => {
    const dispatcher = previewRuntime();
    try {
      await expect(
        dispatcher.query(
          'core.chat.attachmentPreview.read',
          { scope, messageId: 'message-1', path: files.picture },
          { caller: { ...caller, grants: [] } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    } finally {
      await dispatcher.shutdown();
    }
  });
});

// CAN-6995 S7b-1: the dispatcher's chat state reads follow the agent host route.
describe('chat state reads on the agent host route', () => {
  // A read-only main feature: the daemon route admits it (CAN-9199 read
  // admission), and the window-only legacy IPC wrappers still refuse it.
  const caller = ROUTED_CHAT_READER;
  const listed = {
    items: [
      {
        chatId: 'chat-1',
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        title: 'Daemon chat',
        state: 'idle' as const,
        revision: 4,
        createdAt: '2026-12-08T00:00:00.000Z',
      },
    ],
    nextCursor: null,
  };
  const listScope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };

  function daemonFixture(): DaemonChatReads & {
    snapshot: jest.Mock;
    list: jest.Mock;
    transcriptPage: jest.Mock;
    transcriptBlocksPage: jest.Mock;
  } {
    return {
      snapshot: jest.fn(),
      list: jest.fn(),
      transcriptPage: jest.fn(),
      transcriptBlocksPage: jest.fn(),
    };
  }

  it('reads in process on the compiled route and never opens the daemon', async () => {
    const port = portFixture();
    const getState = jest.fn().mockRejectedValue(new Error('in-process store'));
    port.getState = getState;
    const daemon = daemonFixture();
    const dispatcher = createDesktopRuntime({
      getChatStatePort: () => port,
      chatStateReadRoute: { daemon },
    });
    try {
      await expect(
        dispatcher.query('core.chat.list', { scope: listScope }, { caller }),
      ).rejects.toThrow();
      expect(getState).toHaveBeenCalledTimes(1);
      expect(daemon.list).not.toHaveBeenCalled();
      expect(daemon.snapshot).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('answers from the daemon on the daemon route and never reads the in-process store', async () => {
    const port = portFixture();
    const getState = jest.fn();
    port.getState = getState;
    const daemon = daemonFixture();
    daemon.list.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(listed);
      },
    );
    const dispatcher = createDesktopRuntime({
      getChatStatePort: () => port,
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.query('core.chat.list', { scope: listScope }, { caller }),
      ).resolves.toEqual(listed);
      expect(daemon.list).toHaveBeenCalledWith(
        { scope: listScope, pageSize: 100 },
        expect.anything(),
        expect.any(AbortSignal),
        expect.anything(),
      );
      expect(getState).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('fails typed on the daemon route, unreached or refused, with no in-process fallback', async () => {
    const port = portFixture();
    const getState = jest.fn();
    port.getState = getState;
    const daemon = daemonFixture();
    const unreachable = new CanopyClientError({
      kind: 'unavailable',
      message: 'The background service is not running.',
      retry: { kind: 'never' },
    });
    const refused = new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'This daemon does not host chats.',
      retry: { kind: 'never' },
    });
    daemon.snapshot.mockRejectedValue(unreachable);
    daemon.list.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.reject(refused);
      },
    );
    const dispatcher = createDesktopRuntime({
      getChatStatePort: () => port,
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.snapshot.get',
          { scope: listScope },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.query('core.chat.list', { scope: listScope }, { caller }),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // The legacy IPC projection takes the same daemon route and fails the
      // same typed way: nothing in process captured it.
      await expect(
        dispatcher.queryChatStateForLegacyIpc({ scope: listScope }, { caller }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(daemon.snapshot).toHaveBeenCalledTimes(2);
      expect(getState).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  const transcriptScope = {
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };

  it('routes transcript reads in process on the compiled route and never opens the daemon', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const blocksRead = jest.fn().mockResolvedValue({
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 1,
    });
    port.getTranscriptBlocks = blocksRead;
    const daemon = daemonFixture();
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { daemon },
    });
    try {
      await dispatcher.query(
        'core.chat.transcript.page',
        { scope: transcriptScope },
        { caller },
      );
      await dispatcher.query(
        'core.chat.transcript.blocks.page',
        { scope: transcriptScope, messageId: 'message-1', limit: 10 },
        { caller },
      );
      expect(pageRead).toHaveBeenCalledTimes(1);
      expect(blocksRead).toHaveBeenCalledTimes(1);
      expect(daemon.transcriptPage).not.toHaveBeenCalled();
      expect(daemon.transcriptBlocksPage).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('routes transcript reads to the daemon on the daemon route and never reads in process', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const daemon = daemonFixture();
    const daemonPage = {
      messages: [],
      totalMessages: 0,
      transcriptRevision: 2,
      turns: [],
    };
    const daemonBlocks = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 2,
    };
    daemon.transcriptPage.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(daemonPage);
      },
    );
    daemon.transcriptBlocksPage.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(daemonBlocks);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: transcriptScope },
          { caller },
        ),
      ).resolves.toEqual(daemonPage);
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { scope: transcriptScope, messageId: 'message-1', limit: 10 },
          { caller },
        ),
      ).resolves.toEqual(daemonBlocks);
      // Refuse a stale daemon's host-local evidence at the desktop boundary.
      const turn = transcriptTurn();
      delete turn.files;
      daemon.transcriptPage.mockResolvedValueOnce({
        ...daemonPage,
        turns: [turn],
      });
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: transcriptScope, view: 'turns' },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
      expect(pageRead).not.toHaveBeenCalled();
      expect(daemon.transcriptPage).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptBlocksPage).toHaveBeenCalledTimes(1);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('refuses transcript reads typed on the daemon route, unreached or refused, with no in-process fallback', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    // A succeeding getTranscriptBlocks exposes any in-process fallback: a
    // fallback would resolve, not reject, invalidating the assertions below.
    const blocksRead = jest.fn().mockResolvedValue({
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 1,
    });
    port.getTranscriptBlocks = blocksRead;
    const daemon = daemonFixture();
    const unreachable = new CanopyClientError({
      kind: 'unavailable',
      message: 'The background service is not running.',
      retry: { kind: 'never' },
    });
    const refused = new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'This daemon does not serve transcripts.',
      retry: { kind: 'never' },
    });
    daemon.transcriptPage.mockRejectedValue(unreachable);
    daemon.transcriptBlocksPage.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.reject(refused);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: transcriptScope },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { scope: transcriptScope, messageId: 'message-1', limit: 10 },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // The legacy IPC wrappers take the same daemon route and fail the same
      // typed way: nothing in process can project the page.
      await expect(
        dispatcher.queryChatTranscriptPageForLegacyIpc(
          { scope: transcriptScope },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.queryChatTranscriptBlocksForLegacyIpc(
          { scope: transcriptScope, messageId: 'message-1', limit: 10 },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(pageRead).not.toHaveBeenCalled();
      expect(blocksRead).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('refuses transcript reads with an external authority or worker target on the daemon route', async () => {
    const port = portFixture();
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const selectorBlocksRead = jest.fn().mockResolvedValue({
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 1,
    });
    port.getTranscriptBlocks = selectorBlocksRead;
    const daemon = daemonFixture();
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      // authorityId set to a non-local authority
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: { ...transcriptScope, authorityId: 'remote-core' } },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // targetId set to a worker
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: { ...transcriptScope, targetId: 'remote-worker' } },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // blocks.page — authorityId
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          {
            scope: { ...transcriptScope, authorityId: 'remote-core' },
            messageId: 'message-1',
            limit: 10,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // blocks.page — targetId
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          {
            scope: { ...transcriptScope, targetId: 'remote-worker' },
            messageId: 'message-1',
            limit: 10,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // The daemon was never reached and neither in-process path ran.
      expect(daemon.transcriptPage).not.toHaveBeenCalled();
      expect(daemon.transcriptBlocksPage).not.toHaveBeenCalled();
      expect(pageRead).not.toHaveBeenCalled();
      expect(selectorBlocksRead).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('passes the caller abort signal to the daemon on the daemon transcript path and fires when cancelled', async () => {
    const port = portFixture();
    const daemon = daemonFixture();
    const daemonPage = {
      messages: [],
      totalMessages: 0,
      transcriptRevision: 2,
      turns: [],
    };
    const daemonBlocks = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 2,
    };
    // Abort the controller while the mock is still executing (before the
    // promise resolves) so the signal is still live when we check it.
    const pageController = new AbortController();
    const blocksController = new AbortController();
    daemon.transcriptPage.mockImplementation(
      (_params, attempt: { markReached: () => void }, signal?: AbortSignal) => {
        attempt.markReached();
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        pageController.abort();
        expect(signal?.aborted).toBe(true);
        return Promise.resolve(daemonPage);
      },
    );
    daemon.transcriptBlocksPage.mockImplementation(
      (_params, attempt: { markReached: () => void }, signal?: AbortSignal) => {
        attempt.markReached();
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        blocksController.abort();
        expect(signal?.aborted).toBe(true);
        return Promise.resolve(daemonBlocks);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      // The dispatcher rejects with cancelled once the signal fires mid-flight.
      await expect(
        dispatcher.query(
          'core.chat.transcript.page',
          { scope: transcriptScope },
          { caller, signal: pageController.signal },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      await expect(
        dispatcher.query(
          'core.chat.transcript.blocks.page',
          { scope: transcriptScope, messageId: 'message-1', limit: 10 },
          { caller, signal: blocksController.signal },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('strips LOCAL_DESKTOP_AUTHORITY_ID from scope when forwarding transcript reads to the daemon', async () => {
    const port = portFixture();
    const daemon = daemonFixture();
    let capturedPageScope: Record<string, unknown> | undefined;
    let capturedBlocksScope: Record<string, unknown> | undefined;
    daemon.transcriptPage.mockImplementation(
      (
        params: { scope: Record<string, unknown> },
        attempt: { markReached: () => void },
      ) => {
        attempt.markReached();
        capturedPageScope = params.scope;
        return Promise.resolve({
          messages: [],
          totalMessages: 0,
          transcriptRevision: 2,
          turns: [],
        });
      },
    );
    daemon.transcriptBlocksPage.mockImplementation(
      (
        params: { scope: Record<string, unknown> },
        attempt: { markReached: () => void },
      ) => {
        attempt.markReached();
        capturedBlocksScope = params.scope;
        return Promise.resolve({
          messageId: 'message-1',
          firstBlockOrdinal: 0,
          blocks: [],
          blockCount: 0,
          transcriptRevision: 2,
        });
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await dispatcher.query(
        'core.chat.transcript.page',
        { scope: { ...transcriptScope, authorityId: 'local-desktop' } },
        { caller },
      );
      expect(capturedPageScope?.authorityId).toBeUndefined();
      await dispatcher.query(
        'core.chat.transcript.blocks.page',
        {
          scope: { ...transcriptScope, authorityId: 'local-desktop' },
          messageId: 'message-1',
          limit: 10,
        },
        { caller },
      );
      expect(capturedBlocksScope?.authorityId).toBeUndefined();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('forwards deadlineAt to the daemon on the daemon transcript path', async () => {
    const port = portFixture();
    const daemon = daemonFixture();
    let capturedPageMetadata: Record<string, unknown> | undefined;
    let capturedBlocksMetadata: Record<string, unknown> | undefined;
    daemon.transcriptPage.mockImplementation(
      (
        _params,
        attempt: { markReached: () => void },
        _signal?: AbortSignal,
        metadata?: Record<string, unknown>,
      ) => {
        attempt.markReached();
        capturedPageMetadata = metadata;
        return Promise.resolve({
          messages: [],
          totalMessages: 0,
          transcriptRevision: 2,
          turns: [],
        });
      },
    );
    daemon.transcriptBlocksPage.mockImplementation(
      (
        _params,
        attempt: { markReached: () => void },
        _signal?: AbortSignal,
        metadata?: Record<string, unknown>,
      ) => {
        attempt.markReached();
        capturedBlocksMetadata = metadata;
        return Promise.resolve({
          messageId: 'message-1',
          firstBlockOrdinal: 0,
          blocks: [],
          blockCount: 0,
          transcriptRevision: 2,
        });
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    try {
      await dispatcher.query(
        'core.chat.transcript.page',
        { scope: transcriptScope },
        { caller, metadata: { deadlineAt } },
      );
      expect(capturedPageMetadata?.deadlineAt).toBe(deadlineAt);
      await dispatcher.query(
        'core.chat.transcript.blocks.page',
        { scope: transcriptScope, messageId: 'message-1', limit: 10 },
        { caller, metadata: { deadlineAt } },
      );
      expect(capturedBlocksMetadata?.deadlineAt).toBe(deadlineAt);
    } finally {
      await dispatcher.shutdown();
    }
  });

  // CAN-9913 S6: the legacy wrappers App Advisor's readTabs/readMessages call
  // (app-advisor/advisor-chat-read-host.ts, `advisorReadCaller`) take the
  // chat reader rule, not the window-only guard; search too (Mike Q4).
  it('serves App Advisor legacy chat reads and search on the daemon route and still refuses Remote Control', async () => {
    const appAdvisor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:advisor-chat',
      authorityId: 'local-desktop',
      interfaceKind: 'mcp' as const,
      grants: ['core.chat.read' as const],
    };
    const windowCaller = {
      ...appAdvisor,
      clientInstanceId: 'electron-web-contents:7',
      interfaceKind: 'desktop' as const,
    };
    const remoteControl = {
      ...windowCaller,
      principalId: 'remote-device:phone-3',
      clientInstanceId: 'remote-bridge:3',
    };
    const writingAdvisor = {
      ...appAdvisor,
      grants: ['core.chat.read' as const, 'core.chat.write' as const],
    };
    const port = portFixture();
    const getState = jest.fn();
    port.getState = getState;
    const pageRead = jest.spyOn(port, 'getTranscriptPage');
    const daemon = {
      ...daemonFixture(),
      transcriptSearch: jest.fn(),
    };
    const page = {
      messages: [],
      totalMessages: 0,
      transcriptRevision: 3,
      turns: [],
    };
    const blocks = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 3,
    };
    const found = { matches: [], totalCount: 0 };
    daemon.transcriptSearch.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(found);
      },
    );
    // The snapshot reaching the daemon is the proof; its typed outage is
    // distinct from the guard's capability_unavailable.
    daemon.snapshot.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The background service is not running.',
            retry: { kind: 'never' },
          }),
        );
      },
    );
    daemon.transcriptPage.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(page);
      },
    );
    daemon.transcriptBlocksPage.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(blocks);
      },
    );
    const dispatcher = createDesktopRuntime({
      getChatStatePort: () => port,
      chatServices: { getPort: () => port },
      chatStateReadRoute: { route: () => 'daemon', daemon },
    });
    const blocksParams = {
      scope: transcriptScope,
      messageId: 'message-1',
      limit: 10,
    };
    const searchParams = { scope: transcriptScope, query: 'needle' };
    try {
      for (const admitted of [appAdvisor, windowCaller]) {
        await expect(
          dispatcher.queryChatStateForLegacyIpc(
            { scope: listScope },
            { caller: admitted },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        await expect(
          dispatcher.queryChatTranscriptPageForLegacyIpc(
            { scope: transcriptScope },
            { caller: admitted },
          ),
        ).resolves.toMatchObject({ canonicalResult: page });
        await expect(
          dispatcher.queryChatTranscriptBlocksForLegacyIpc(blocksParams, {
            caller: admitted,
          }),
        ).resolves.toMatchObject({ canonicalResult: blocks });
        await expect(
          dispatcher.queryChatTranscriptSearchForLegacyIpc(searchParams, {
            caller: admitted,
          }),
        ).resolves.toEqual({ canonicalResult: found, legacyResult: found });
      }
      expect(daemon.snapshot).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptPage).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptBlocksPage).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptSearch).toHaveBeenCalledTimes(2);

      // Remote Control and an advisor holding a write grant stay refused,
      // typed, before the daemon.
      for (const refused of [remoteControl, writingAdvisor]) {
        await expect(
          dispatcher.queryChatStateForLegacyIpc(
            { scope: listScope },
            { caller: refused },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(
          dispatcher.queryChatTranscriptPageForLegacyIpc(
            { scope: transcriptScope },
            { caller: refused },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(
          dispatcher.queryChatTranscriptBlocksForLegacyIpc(blocksParams, {
            caller: refused,
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(
          dispatcher.queryChatTranscriptSearchForLegacyIpc(searchParams, {
            caller: refused,
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      }
      expect(daemon.snapshot).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptPage).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptBlocksPage).toHaveBeenCalledTimes(2);
      expect(daemon.transcriptSearch).toHaveBeenCalledTimes(2);
      expect(getState).not.toHaveBeenCalled();
      expect(pageRead).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });
});

describe('chat content reads on the agent host route', () => {
  // A read-only main feature: the daemon route admits it (CAN-9199 read
  // admission), and the window-only legacy IPC wrappers still refuse it.
  const caller = ROUTED_CHAT_READER;
  const contentScope = {
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  const visualRef = {
    version: 1 as const,
    visualId: 'vis_123e4567-e89b-42d3-a456-426614174000',
    artifactId: `sha256-v1-${'a'.repeat(64)}`,
    byteLength: 4,
    sha256: 'a'.repeat(64),
    mediaType: 'text/html' as const,
    title: 'Visual',
    maxHeight: 400,
  };
  const visualParams = {
    scope: contentScope,
    messageId: 'message-1',
    toolUseId: 'tool-1',
    reference: visualRef,
    offset: 0,
    limit: 10,
  };

  function daemonContentFixture(): DaemonChatContentReads & {
    contentRead: jest.Mock;
    toolOutputRead: jest.Mock;
    visualRead: jest.Mock;
    directoryList: jest.Mock;
    sendReceipt: jest.Mock;
  } {
    return {
      contentRead: jest.fn(),
      toolOutputRead: jest.fn(),
      visualRead: jest.fn(),
      directoryList: jest.fn(),
      sendReceipt: jest.fn(),
    };
  }

  it('reads in process on the compiled route and never opens the daemon', async () => {
    const port = portFixture();
    const readVisual = jest.spyOn(port, 'readVisual');
    const daemon = daemonContentFixture();
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { daemon },
    });
    try {
      await dispatcher.query('core.chat.visual.read', visualParams, { caller });
      expect(readVisual).toHaveBeenCalledTimes(1);
      expect(daemon.visualRead).not.toHaveBeenCalled();
      expect(daemon.contentRead).not.toHaveBeenCalled();
      expect(daemon.toolOutputRead).not.toHaveBeenCalled();
      expect(daemon.directoryList).not.toHaveBeenCalled();
      expect(daemon.sendReceipt).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('answers from the daemon on the daemon route and never reads in process', async () => {
    const port = portFixture();
    const readVisual = jest.spyOn(port, 'readVisual');
    const daemon = daemonContentFixture();
    const visualResult = {
      data: Buffer.from([0xf0, 0x9f, 0x8c, 0xb2]).toString('base64'),
      offset: 0,
      length: 4,
      byteLength: 4,
      sha256: 'a'.repeat(64),
    };
    const directoryResult = {
      live: [{ chatId: 'chat-1', title: 'Chat', createdAt: null }],
      archivedChatIds: [],
    };
    daemon.visualRead.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(visualResult);
      },
    );
    daemon.directoryList.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(directoryResult);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.query('core.chat.visual.read', visualParams, { caller }),
      ).resolves.toEqual(visualResult);
      expect(daemon.visualRead).toHaveBeenCalledTimes(1);
      expect(readVisual).not.toHaveBeenCalled();
      await expect(
        dispatcher.query(
          'core.chat.directory.list',
          { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
          { caller },
        ),
      ).resolves.toEqual(directoryResult);
      expect(daemon.directoryList).toHaveBeenCalledTimes(1);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('fails typed on the daemon route, unreached or refused, with no in-process fallback', async () => {
    const port = portFixture();
    const readVisual = jest.spyOn(port, 'readVisual');
    const readToolOutput = jest.spyOn(port, 'readToolOutput');
    const daemon = daemonContentFixture();
    const unreachable = new CanopyClientError({
      kind: 'unavailable',
      message: 'The background service is not running.',
      retry: { kind: 'never' },
    });
    const refused = new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'This daemon does not serve chat content.',
      retry: { kind: 'never' },
    });
    daemon.visualRead.mockRejectedValueOnce(unreachable);
    daemon.toolOutputRead.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.reject(refused);
      },
    );
    daemon.contentRead.mockRejectedValueOnce(unreachable);
    daemon.directoryList.mockRejectedValueOnce(unreachable);
    daemon.sendReceipt.mockRejectedValueOnce(unreachable);
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    const toolOutputRef = {
      version: 1 as const,
      artifactId: `sha256-v1-${'b'.repeat(64)}`,
      byteLength: 50,
      sha256: 'b'.repeat(64),
      encoding: 'utf-8' as const,
      mediaType: 'text/plain' as const,
    };
    const toolOutputParams = {
      scope: contentScope,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: toolOutputRef,
      offset: 0,
      limit: 100,
    };
    try {
      await expect(
        dispatcher.query('core.chat.visual.read', visualParams, { caller }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.query('core.chat.toolOutput.read', toolOutputParams, {
          caller,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      await expect(
        dispatcher.query(
          'core.chat.content.read',
          {
            scope: contentScope,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            offset: 0,
            limit: 1000,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.query(
          'core.chat.directory.list',
          { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatcher.query(
          'core.chat.send.receipt',
          { scope: contentScope, commandId: 'cmd-1' },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      // No in-process fallback: port methods were never called.
      expect(readVisual).not.toHaveBeenCalled();
      expect(readToolOutput).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('refuses content reads with an external authority or worker target on the daemon route', async () => {
    const port = portFixture();
    const readVisual = jest.spyOn(port, 'readVisual');
    const daemon = daemonContentFixture();
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      // authorityId set to a non-local authority
      await expect(
        dispatcher.query(
          'core.chat.visual.read',
          {
            ...visualParams,
            scope: { ...contentScope, authorityId: 'remote-core' },
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // targetId set to a worker
      await expect(
        dispatcher.query(
          'core.chat.visual.read',
          {
            ...visualParams,
            scope: { ...contentScope, targetId: 'remote-worker' },
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      // The daemon was never reached and the in-process visual read never ran.
      expect(daemon.visualRead).not.toHaveBeenCalled();
      expect(readVisual).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('forwards every daemon content read without the local authority, with the caller signal and request metadata', async () => {
    const port = portFixture();
    const daemon = daemonContentFixture();
    const forwarded: Array<{
      read: string;
      scope: Record<string, unknown>;
      signal: AbortSignal | undefined;
      metadata: Record<string, unknown> | undefined;
    }> = [];
    const answer =
      (read: string, result: unknown) =>
      (
        params: { scope: Record<string, unknown> },
        attempt: { markReached: () => void },
        signal?: AbortSignal,
        metadata?: Record<string, unknown>,
      ): Promise<unknown> => {
        attempt.markReached();
        forwarded.push({ read, scope: params.scope, signal, metadata });
        return Promise.resolve(result);
      };
    daemon.visualRead.mockImplementation(
      answer('visual', {
        data: Buffer.from([0xf0, 0x9f, 0x8c, 0xb2]).toString('base64'),
        offset: 0,
        length: 4,
        byteLength: 4,
        sha256: 'a'.repeat(64),
      }),
    );
    daemon.toolOutputRead.mockImplementation(
      answer('toolOutput', { text: 'hello', byteLength: 5 }),
    );
    daemon.contentRead.mockImplementation(
      answer('content', { text: 'body text', byteLength: 9 }),
    );
    daemon.directoryList.mockImplementation(
      answer('directory', { live: [], archivedChatIds: [] }),
    );
    daemon.sendReceipt.mockImplementation(
      answer('receipt', { outcome: 'missing' }),
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    const localScope = { ...contentScope, authorityId: 'local-desktop' };
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const traceparent =
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const request = { caller, metadata: { deadlineAt, traceparent } };
    try {
      await dispatcher.query(
        'core.chat.visual.read',
        { ...visualParams, scope: localScope },
        request,
      );
      await dispatcher.query(
        'core.chat.toolOutput.read',
        {
          scope: localScope,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          reference: {
            version: 1 as const,
            artifactId: `sha256-v1-${'b'.repeat(64)}`,
            byteLength: 50,
            sha256: 'b'.repeat(64),
            encoding: 'utf-8' as const,
            mediaType: 'text/plain' as const,
          },
          offset: 0,
          limit: 100,
        },
        request,
      );
      await dispatcher.query(
        'core.chat.content.read',
        {
          scope: localScope,
          messageId: 'message-1',
          blockOrdinal: 0,
          field: 'text',
          offset: 0,
          limit: 1000,
        },
        request,
      );
      await dispatcher.query(
        'core.chat.directory.list',
        {
          scope: {
            workspaceId: 'project-1',
            worktreeId: 'worktree-1',
            authorityId: 'local-desktop',
          },
        },
        request,
      );
      await dispatcher.query(
        'core.chat.send.receipt',
        { scope: localScope, commandId: 'command-1' },
        request,
      );
      expect(forwarded.map(({ read }) => read)).toEqual([
        'visual',
        'toolOutput',
        'content',
        'directory',
        'receipt',
      ]);
      for (const call of forwarded) {
        // The daemon refuses the Electron-side authority id, so it never
        // reaches the daemon.
        expect(call.scope).not.toHaveProperty('authorityId');
        expect(call.scope).toMatchObject({
          workspaceId: 'project-1',
          worktreeId: 'worktree-1',
        });
        expect(call.signal).toBeInstanceOf(AbortSignal);
        expect(call.metadata).toMatchObject({ deadlineAt, traceparent });
      }
    } finally {
      await dispatcher.shutdown();
    }
  });

  it("refuses a daemon directory list for another owner's workflow scope before the daemon is reached (CAN-8244)", async () => {
    const port = portFixture();
    const daemon = daemonContentFixture();
    daemon.directoryList.mockImplementation(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve({ live: [], archivedChatIds: [] });
      },
    );
    let selectedPersonal = false;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve({ kind: 'personal' }),
      selectedOwner: () =>
        Promise.resolve(
          selectedPersonal
            ? { kind: 'personal' }
            : {
                kind: 'organization',
                organizationId: '6e20ec28-4080-4a6f-b8c8-236654fa4783',
              },
        ),
    });
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    const workflowScope = {
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'wf-0b5f1d2e-7a64-4c1e-9d3a-2f8e6b4c1a90',
    };
    try {
      await expect(
        dispatcher.query(
          'core.chat.directory.list',
          { scope: workflowScope },
          { caller },
        ),
      ).rejects.toMatchObject({
        // The guard's refusal is untyped, so the dispatcher answers internal,
        // exactly as it does for the in-process directory list.
        payload: { kind: 'internal' },
      });
      expect(daemon.directoryList).not.toHaveBeenCalled();
      // The same request for the scope's pinned owner reaches the daemon, so
      // the refusal above comes from the owner check and nothing else.
      selectedPersonal = true;
      await expect(
        dispatcher.query(
          'core.chat.directory.list',
          { scope: workflowScope },
          { caller },
        ),
      ).resolves.toEqual({ live: [], archivedChatIds: [] });
      expect(daemon.directoryList).toHaveBeenCalledTimes(1);
      expect(daemon.directoryList).toHaveBeenCalledWith(
        { scope: workflowScope },
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    } finally {
      setWorkflowScopeOwnerSourcesForTesting(null);
      await dispatcher.shutdown();
    }
  });

  it('captures daemon tool-output reads for the legacy IPC wrapper and preserves cancellation', async () => {
    const port = portFixture();
    const readToolOutput = jest.spyOn(port, 'readToolOutput');
    const daemon = daemonContentFixture();
    const toolOutputRef = {
      version: 1 as const,
      artifactId: `sha256-v1-${'b'.repeat(64)}`,
      byteLength: 20,
      sha256: 'b'.repeat(64),
      encoding: 'utf-8' as const,
      mediaType: 'text/plain' as const,
    };
    const toolOutputParams = {
      scope: contentScope,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: toolOutputRef,
      offset: 0,
      limit: 100,
    };
    const daemonOutput = {
      text: 'daemon output',
      nextOffset: 13,
      byteLength: 20,
    };
    daemon.toolOutputRead.mockImplementationOnce(
      (_params, attempt: { markReached: () => void }) => {
        attempt.markReached();
        return Promise.resolve(daemonOutput);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatContentReadRoute: { route: () => 'daemon', daemon },
    });
    try {
      await expect(
        dispatcher.queryChatToolOutputForLegacyIpc(
          toolOutputParams,
          { caller },
          'output-daemon-1',
        ),
      ).resolves.toEqual({
        canonicalResult: daemonOutput,
        legacyResult: daemonOutput,
      });
      expect(daemon.toolOutputRead).toHaveBeenCalledTimes(1);
      expect(readToolOutput).not.toHaveBeenCalled();

      let observedSignal: AbortSignal | undefined;
      let startedResolve: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      daemon.toolOutputRead.mockImplementationOnce(
        (
          _params,
          attempt: { markReached: () => void },
          signal?: AbortSignal,
        ) => {
          attempt.markReached();
          observedSignal = signal;
          startedResolve?.();
          // Stops on its abort, as the daemon read does, so the runtime's
          // shutdown, which waits for live handlers (CAN-9910), drains it.
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new Error('Read cancelled.'));
            });
          });
        },
      );
      const controller = new AbortController();
      const pending = dispatcher.queryChatToolOutputForLegacyIpc(
        toolOutputParams,
        { caller, signal: controller.signal },
        'output-daemon-2',
      );
      await started;
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      expect(observedSignal?.aborted).toBe(true);

      daemon.toolOutputRead.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The background service is not running.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        dispatcher.queryChatToolOutputForLegacyIpc(
          toolOutputParams,
          { caller },
          'output-daemon-3',
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(readToolOutput).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });
});

describe('CAN-9199 S12 daemon transcript projection equivalence', () => {
  // A read-only main feature: the daemon route admits it (CAN-9199 read
  // admission), and the window-only legacy IPC wrappers still refuse it.
  const caller = ROUTED_CHAT_READER;
  it('keeps continuation-only files in the local capture and off both portable pages', async () => {
    const { portableDaemonTranscriptPage } =
      await import('../../../../../core-daemon/src/chat-host-transcript-projection');
    const port = portFixture();
    const turn = transcriptTurn();
    delete turn.files;
    const raw = {
      messages: [],
      totalMessages: 2,
      transcriptRevision: 2,
      turns: [turn],
    };
    jest.spyOn(port, 'getTranscriptPage').mockResolvedValue(raw);
    const desktop = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      const { legacyResult, canonicalResult } =
        await desktop.queryChatTranscriptPageForLegacyIpc(
          { scope, view: 'turns' },
          { caller },
        );
      expect(legacyResult.turns?.[0]?.continuations?.second.files).toEqual([
        continuationFile,
      ]);
      expect(canonicalResult).toEqual(portableDaemonTranscriptPage(raw, false));
      expect(canonicalResult.turns?.[0]).toHaveProperty(
        'continuations.second.finalMessageIds',
        ['message-1'],
      );
      expect(canonicalResult.turns?.[0]).not.toHaveProperty(
        'continuations.second.files',
      );
      expect(canonicalResult.turns?.[0]).not.toHaveProperty(
        'continuations.first.files',
      );
    } finally {
      await desktop.shutdown();
    }
  });

  it('matches the desktop handler for transcript pages and raw/bounded block pages over the same stored fixture', async () => {
    const { portableDaemonTranscriptPage, portableDaemonTranscriptBlocks } =
      await import('../../../../../core-daemon/src/chat-host-transcript-projection');
    const { fitDaemonBoundedBlockPage } =
      await import('../../../../../core-daemon/src/chat-host-bounded-block-page');
    const port = portFixture();
    const request = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const raw = await port.getTranscriptPage(request);
    const blocks: ChatTranscriptBlocksPage['blocks'] = [
      Object.assign(
        { type: 'text' as const, text: 'x'.repeat(20_000) },
        { attachmentPath: '/private/body.txt' },
      ),
      { type: 'image', path: '/private/image.png', alt: 'Image' },
      {
        type: 'compaction_info',
        timestamp: 1,
        provider: 'claude',
        interfaceMode: 'canopy',
        transcriptPath: '/private/raw.jsonl',
      },
    ];
    const readBlocks = (
      input: ChatTranscriptBlocksRequest,
    ): Promise<ChatTranscriptBlocksPage> => {
      const first =
        input.cursor === undefined
          ? (input.firstBlockOrdinal ?? 0)
          : Number(input.cursor);
      const selected = blocks.slice(first, first + input.limit);
      const next = first + selected.length;
      return Promise.resolve({
        messageId: input.messageId,
        firstBlockOrdinal: first,
        blocks: selected,
        blockCount: blocks.length,
        transcriptRevision: 7,
        ...(next < blocks.length
          ? { cursor: String(next), nextBlockOrdinal: next }
          : {}),
      });
    };
    port.getTranscriptBlocks = readBlocks;
    const desktop = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      for (const target of [
        undefined,
        {
          kind: 'delegation' as const,
          chatId: scope.chatId,
          delegationId: 's12-child',
          runGeneration: 1,
        },
      ]) {
        expect(
          await desktop.query(
            'core.chat.transcript.page',
            { scope, target },
            { caller },
          ),
          // CAN-10128: a primary raw page that dropped a hidden row names
          // its rows' ordinals; a delegation page does not.
        ).toEqual(portableDaemonTranscriptPage(raw, target === undefined));
        const blockParams = { scope, target, messageId: 'message-1', limit: 1 };
        const storedRequest = {
          ...request,
          target,
          messageId: blockParams.messageId,
          limit: 1,
        };
        const first = await readBlocks(storedRequest);
        expect(
          await desktop.query('core.chat.transcript.blocks.page', blockParams, {
            caller,
          }),
        ).toEqual(
          CoreChatTranscriptBlocksPageResultSchema.parse({
            ...first,
            blocks: portableDaemonTranscriptBlocks(first.blocks),
          }),
        );
        const next = await readBlocks({
          ...storedRequest,
          cursor: first.cursor,
          limit: 10,
        });
        expect(
          await desktop.query(
            'core.chat.transcript.blocks.page',
            { ...blockParams, cursor: first.cursor, limit: 10 },
            { caller },
          ),
        ).toEqual(
          CoreChatTranscriptBlocksPageResultSchema.parse({
            ...next,
            blocks: portableDaemonTranscriptBlocks(next.blocks),
          }),
        );
        expect(
          await desktop.query(
            'core.chat.transcript.blocks.page',
            { ...blockParams, limit: 10, projection: 'bounded-v1' },
            { caller },
          ),
        ).toEqual(
          await fitDaemonBoundedBlockPage(
            { ...storedRequest, limit: 10 },
            readBlocks,
          ),
        );
      }
    } finally {
      await desktop.shutdown();
    }
  });
});

describe('CAN-9199 S16 daemon content read equivalence', () => {
  // A read-only main feature: the daemon route admits it (CAN-9199 read
  // admission), and the window-only legacy IPC wrappers still refuse it.
  const caller = ROUTED_CHAT_READER;
  it('matches the desktop handlers for directory.list, send.receipt, content.read, toolOutput.read and visual.read over the same stored fixtures', async () => {
    const {
      projectDaemonChatDirectory,
      projectDaemonSendReceipt,
      projectDaemonVisualRead,
    } = await import('../../../../../core-daemon/src/chat-host-reads-content');
    const tabsFile = {
      version: 1,
      activeTabId: 'chat-1',
      tabs: [
        {
          id: 'chat-1',
          title: 'Stored title',
          customTitle: 'Custom title',
          description: 'About this chat',
          createdAt: '2026-12-11T00:00:00.000Z',
          messages: [],
          transcript: { lastMessageAt: 1_765_411_200_000 },
        },
        { id: 'chat-2', title: 'No dates', messages: [] },
        {
          id: 'file-1',
          kind: 'file',
          title: 'README.md',
          createdAt: '2026-12-11T00:00:00.000Z',
          messages: [],
        },
      ],
    } as unknown as ChatTabsFile;
    const archivesFile = {
      version: 1,
      archived: [{ tab: { id: 'archived-1' } }],
    } as unknown as ArchivedChatsFile;
    type StoredReceipt = Parameters<typeof projectDaemonSendReceipt>[0];
    const receipts: Record<string, StoredReceipt> = {
      matched: {
        commandId: 'matched',
        revision: 4,
        outcome: 'applied',
        entityId: scope.chatId,
        messageId: 'message-1',
      },
      'other-chat': {
        commandId: 'other-chat',
        revision: 5,
        outcome: 'applied',
        entityId: 'chat-2',
        messageId: 'message-1',
      },
      'no-message': {
        commandId: 'no-message',
        revision: 6,
        outcome: 'rejected',
        entityId: scope.chatId,
      },
    };
    const port = portFixture();
    port.getCommandReceipt = (
      request,
    ): ReturnType<NonNullable<ChatStateCommandPort['getCommandReceipt']>> =>
      Promise.resolve(receipts[request.commandId] ?? null);
    port.readTranscriptContent = (): Promise<ChatToolOutputResponse> =>
      Promise.resolve({ text: 'body', nextOffset: 4, byteLength: 9 });
    const desktop = createDesktopRuntime({
      chatServices: { getPort: () => port },
      chatDirectoryHost: {
        readTabs: () => Promise.resolve(tabsFile),
        readArchives: () => Promise.resolve(archivesFile),
      },
    });
    try {
      expect(
        await desktop.query(
          'core.chat.directory.list',
          {
            scope: {
              workspaceId: scope.workspaceId,
              worktreeId: scope.worktreeId,
            },
          },
          { caller },
        ),
      ).toEqual(projectDaemonChatDirectory({ tabsFile, archivesFile }));
      for (const commandId of [
        'matched',
        'other-chat',
        'no-message',
        'missing',
      ]) {
        expect(
          await desktop.query(
            'core.chat.send.receipt',
            { scope, commandId },
            { caller },
          ),
        ).toEqual(projectDaemonSendReceipt(receipts[commandId], scope.chatId));
      }
      const reference = {
        version: 1 as const,
        artifactId: `sha256-v1-${'c'.repeat(64)}`,
        byteLength: 5,
        sha256: 'c'.repeat(64),
        encoding: 'utf-8' as const,
        mediaType: 'text/plain' as const,
      };
      // The daemon returns the repository's range as is, as the desktop does.
      expect(
        await desktop.query(
          'core.chat.toolOutput.read',
          {
            scope,
            messageId: 'message-1',
            toolUseId: 'tool-1',
            reference,
            offset: 0,
            limit: 64,
          },
          { caller },
        ),
      ).toEqual({ text: 'hello', byteLength: 5 });
      expect(
        await desktop.query(
          'core.chat.content.read',
          {
            scope,
            messageId: 'message-1',
            blockOrdinal: 0,
            field: 'text',
            offset: 0,
            limit: 64,
          },
          { caller },
        ),
      ).toEqual({ text: 'body', nextOffset: 4, byteLength: 9 });
      const visual = await port.readVisual(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          reference: {
            version: 1,
            visualId: 'vis_123e4567-e89b-42d3-a456-426614174000',
            artifactId: `sha256-v1-${'a'.repeat(64)}`,
            byteLength: 4,
            sha256: 'a'.repeat(64),
            mediaType: 'text/html',
            title: 'Visual',
            maxHeight: 400,
          },
          offset: 0,
          limit: 64,
        },
        undefined,
      );
      expect(
        await desktop.query(
          'core.chat.visual.read',
          {
            scope,
            messageId: 'message-1',
            toolUseId: 'tool-1',
            reference: {
              version: 1,
              visualId: 'vis_123e4567-e89b-42d3-a456-426614174000',
              artifactId: `sha256-v1-${'a'.repeat(64)}`,
              byteLength: 4,
              sha256: 'a'.repeat(64),
              mediaType: 'text/html',
              title: 'Visual',
              maxHeight: 400,
            },
            offset: 0,
            limit: 64,
          },
          { caller },
        ),
      ).toEqual(projectDaemonVisualRead(visual));
    } finally {
      await desktop.shutdown();
    }
  });
});

describe('CAN-9199 S19 daemon transcript search equivalence', () => {
  // A read-only main feature: the daemon route admits it (CAN-9199 read
  // admission), and the window-only legacy IPC wrappers still refuse it.
  const caller = ROUTED_CHAT_READER;
  it('forwards the request the daemon sends to repository.search and returns its result unchanged, for primary and delegation targets', async () => {
    const port = portFixture();
    // Desktop ChatStateService.searchTranscript is repository.search for
    // every target (chat-state-service golden); the daemon handler returns
    // repository.search unchanged, so the desktop reply must be that result.
    const stored = {
      matches: [
        { messageId: 'user-1', turnId: 'user-1', count: 1 },
        { messageId: 'assistant-1', turnId: 'user-1', count: 2 },
      ],
      totalCount: 3,
    };
    const search = jest
      .spyOn(port, 'searchTranscript')
      .mockResolvedValue(stored);
    const desktop = createDesktopRuntime({
      chatServices: { getPort: () => port },
    });
    try {
      for (const target of [
        undefined,
        {
          kind: 'delegation' as const,
          chatId: scope.chatId,
          delegationId: 's19-child',
          runGeneration: 1,
        },
      ]) {
        search.mockClear();
        expect(
          await desktop.query(
            'core.chat.transcript.search',
            { scope, ...(target ? { target } : {}), query: 'needle' },
            { caller },
          ),
        ).toEqual(stored);
        // The same request shape the daemon hands to repository.search.
        expect(search).toHaveBeenCalledTimes(1);
        const { requestId, ...forwarded } = search.mock.calls[0]?.[0] ?? {
          requestId: undefined,
        };
        expect(typeof requestId).toBe('string');
        expect(forwarded).toEqual({
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          ...(target ? { target } : {}),
          query: 'needle',
        });
      }
    } finally {
      await desktop.shutdown();
    }
  });
});

describe('CAN-9199 daemon chat state port', () => {
  const local = {
    ...caller,
    principalId: 'local-desktop-user',
    interfaceKind: 'desktop' as const,
    clientInstanceId: 'electron-web-contents:42',
  };
  const pair = {
    projectId: 'ws-port',
    worktreeId: '11111111-1111-4111-8111-111111111111',
  };
  const chat = { ...pair, chatId: 'port-chat' };
  const workspace = {
    workspaceId: pair.projectId,
    worktreeId: pair.worktreeId,
  };

  it('keeps search stable while only the active sidecar advances', () => {
    const descriptor = {
      format: 'complete-message-jsonl-v1' as const,
      committedMessageCount: 2,
      committedByteLength: 341,
      committedDigest: 'same-prefix',
      transcriptRevision: 7,
      hasActiveSidecar: true,
    };
    expect(
      transcriptSearchContentKey({ ...descriptor, transcriptRevision: 8 }),
    ).toBe(transcriptSearchContentKey(descriptor));
    expect(
      transcriptSearchContentKey({
        ...descriptor,
        committedDigest: 'new-prefix',
      }),
    ).not.toBe(transcriptSearchContentKey(descriptor));
  });

  it('keeps the daemon port absent under compiled ownership', async () => {
    const dispatcher = createDesktopRuntime({});
    try {
      expect(dispatcher.daemonChatStatePort).toBeUndefined();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('stops listening to the daemon stream when the port subscriber leaves', async () => {
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const listener = jest.fn();
    const dispatcher = createDesktopRuntime({
      chatStateReadRoute: { route: () => 'daemon' },
      chatEventsRoute: {
        route: () => 'daemon',
        platform: () => 'win32',
        daemon: {
          open: (_params, { onFrame }, attempt) => {
            attempt.markReached();
            onFrame({
              kind: 'item',
              cursor: { daemonEpoch: 'port', sequence: 1 },
              item: {
                schemaVersion: 1,
                ...pair,
                eventId: 'event-1',
                occurredAt: '2026-12-13T00:00:00.000Z',
                baseRevision: 0,
                revision: 1,
                changes: [{ type: 'tab.removed', tabId: chat.chatId }],
              },
            });
            ready.resolve();
            return Promise.resolve({ close: (): void => closed.resolve() });
          },
        },
      },
    });
    try {
      const port = dispatcher.daemonChatStatePort;
      if (!port) throw new Error('No daemon chat port');
      const unsubscribe = port.subscribe(listener);
      await ready.promise;
      unsubscribe();
      await closed.promise;
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'event-1' }),
      );
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('round-trips the installed port and legacy window reads through the daemon handlers over a real V2 scope', async () => {
    // Like separate processes, the daemon and desktop must not share the
    // storage and workspace host slots installed by their composition roots.
    await jest.isolateModulesAsync(async () => {
      const { installDaemonChatHostPorts } =
        await import('../../../../../core-daemon/src/chat-host-ports');
      const { installDaemonWorktreeRowSource } =
        await import('../../../../../core-daemon/src/worktree-row-source');
      const { createDaemonChatReadsModule } =
        await import('../../../../../core-daemon/src/chat-host-reads');
      const { createDaemonChatLifecycleModule } =
        await import('../../../../../core-daemon/src/chat-host-lifecycle');
      const { ChatStateV2Repository } =
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
      const { AGENT_HOST_NAMESPACES } =
        await import('@canopy/core-runtime/node/agent/hosting');
      const { STORAGE_OWNERSHIP } =
        await import('@canopy/core-runtime/storage');
      const { selectAgentHostRoute } =
        await import('@canopy/desktop-shared/node/agent-host-route/selector');
      const { CORE_QUERY_DEFINITIONS, CoreChatLifecycleResultSchema } =
        await import('@canopy/protocol/canopy-core');
      const namespaces = new Set<string>(AGENT_HOST_NAMESPACES);
      const ownership: StorageOwnershipRow[] = [
        ...STORAGE_OWNERSHIP.filter((row) => !namespaces.has(row.id)),
        ...AGENT_HOST_NAMESPACES.map(
          (id): StorageOwnershipRow => ({
            id,
            transitionOwner: 'daemon',
            currentWriters: ['daemon'],
            schemaVersion: 1,
            backupPolicy: 'required_before_flip',
          }),
        ),
      ];
      const home = resolveCodexHomeFromEnvironment();
      if (!home) throw new Error('Missing image home');
      const saved = join(home, 'generated_images', 'thread', 'saved.png');
      const route = (): AgentHostRoute => selectAgentHostRoute(ownership);
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'chat-port-')),
      );
      const dir = join(dataRoot, 'workspaces', pair.projectId);
      await mkdir(dir, { recursive: true });
      const createdAt = '2026-12-13T00:00:00.000Z';
      await writeFile(
        join(dir, 'workspace.json'),
        JSON.stringify({ version: 1, id: pair.projectId, type: 'single-repo' }),
      );
      await writeFile(
        join(dir, 'worktrees.json'),
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: pair.worktreeId,
              storageKey: 'wt-port',
              displayName: 'wt-port',
              branchName: 'main',
              createdAt,
            },
          ],
        }),
      );
      const releaseRows = installDaemonWorktreeRowSource(dataRoot);
      const releasePorts = installDaemonChatHostPorts({
        dataRoot,
        toolsNamespace: 'canopy',
      });
      const repository = new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: ownership,
        enableFormat4: true,
      });
      const options = {
        getRepository: (): typeof repository => repository,
        dataRoot,
        ownership,
      };
      const reads = createDaemonChatReadsModule(options).handlers.queries;
      const { createDaemonChatContentReadsModule } =
        await import('../../../../../core-daemon/src/chat-host-reads-content');
      const content =
        createDaemonChatContentReadsModule(options).handlers.queries;
      const writes =
        createDaemonChatLifecycleModule(options).handlers.instructions;
      const context = {
        caller: local,
        requestId: 'port-read',
        metadata: {},
        signal: new AbortController().signal,
      };
      const main = jest.fn(() => {
        throw new Error('opened main state');
      });
      const dispatcher = createDesktopRuntime({
        getChatStatePort: main,
        chatServices: { getPort: main },
        chatStateReadRoute: {
          route,
          daemon: {
            snapshot: async (params, attempt) => {
              attempt.markReached();
              return CORE_QUERY_DEFINITIONS[
                'core.chat.snapshot.get'
              ].result.parse(
                await reads['core.chat.snapshot.get'](params, context),
              );
            },
            list: jest.fn(),
            transcriptPage: async (params, attempt) => {
              attempt.markReached();
              return CoreChatTranscriptPageResultSchema.parse(
                await reads['core.chat.transcript.page'](params, context),
              );
            },
            transcriptSearch: async (params, attempt, signal) => {
              attempt.markReached();
              return CORE_QUERY_DEFINITIONS[
                'core.chat.transcript.search'
              ].result.parse(
                await reads['core.chat.transcript.search'](params, {
                  ...context,
                  signal: signal ?? context.signal,
                }),
              );
            },
            transcriptBlocksPage: async (params, attempt) => {
              attempt.markReached();
              return CoreChatTranscriptBlocksPageResultSchema.parse(
                await reads['core.chat.transcript.blocks.page'](
                  params,
                  context,
                ),
              );
            },
          },
        },
        chatEventsRoute: {
          route,
          daemon: {
            open: (_params, _options, attempt) => {
              attempt.markReached();
              return Promise.resolve({ close: jest.fn() });
            },
          },
        },
        chatContentReadRoute: {
          route,
          daemon: {
            contentRead: async (params, attempt, signal) => {
              attempt.markReached();
              return CORE_QUERY_DEFINITIONS[
                'core.chat.content.read'
              ].result.parse(
                await content['core.chat.content.read'](params, {
                  ...context,
                  signal: signal ?? context.signal,
                }),
              );
            },
            directoryList: jest.fn(),
            sendReceipt: jest.fn(),
            toolOutputRead: jest.fn(),
            visualRead: jest.fn(),
          },
        },
        chatLifecycleRoute: {
          route,
          platform: () => 'win32',
          workspaceType: () => 'single-repo',
          daemon: {
            write: async ({ operation, params }, attempt, signal, metadata) => {
              attempt.markReached();
              attempt.markDispatched();
              return CoreChatLifecycleResultSchema.parse(
                await writes[operation](params, {
                  ...context,
                  signal: signal ?? context.signal,
                  metadata: metadata ?? {},
                }),
              );
            },
          },
        },
      });
      try {
        await repository.transact(
          pair,
          [
            {
              type: 'tab.created',
              tab: {
                id: chat.chatId,
                title: 'Stored',
                providerType: 'codex',
                executionHarness: 'codex',
                modelConfig: { speed: 'ultrafast' },
                createdAt,
                messages: [
                  {
                    id: 'prompt',
                    role: 'user',
                    timestamp: 1,
                    blocks: [{ type: 'text', text: 'portsearch' }],
                    attachmentPaths: ['/private/host'],
                  },
                  {
                    id: 'answer',
                    role: 'assistant',
                    timestamp: 2,
                    blocks: [
                      { type: 'text', text: 'hello' },
                      {
                        type: 'image',
                        path: saved,
                        alt: 'Saved',
                      },
                      {
                        type: 'image',
                        path: '',
                        alt: 'Inline',
                        dataUrl: 'data:image/png;base64,AAAA',
                      },
                      {
                        type: 'file_references',
                        references: [
                          {
                            displayPath: '/private/host.txt',
                            absolutePath: '/private/host.txt',
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
          { source: 'renderer-command', mutationId: 'seed-port' },
        );
        const port = dispatcher.daemonChatStatePort;
        if (!port) throw new Error('No daemon chat port');
        const snapshot = await port.getState(pair);
        expect(snapshot.tabsFile.tabs).toMatchObject([
          {
            id: chat.chatId,
            title: 'Stored',
            modelConfig: { speed: 'ultrafast' },
            transcriptLoaded: false,
            messages: [],
          },
        ]);
        const savedTab = snapshot.tabsFile.tabs[0];
        if (!savedTab) throw new Error('Missing saved Codex tab');
        const defaults = { modelConfig: { speed: 'fast' as const } };
        expect(fromPersistedTab(savedTab, defaults)).toMatchObject({
          modelConfig: { speed: 'ultrafast' },
          fastModeExplicit: true,
        });
        expect(
          fromPersistedTab({ ...savedTab, modelConfig: undefined }, defaults),
        ).toMatchObject({
          modelConfig: { speed: 'fast' },
          fastModeExplicit: false,
        });
        await expect(
          dispatcher.queryChatStateForLegacyIpc(
            { scope: workspace },
            { caller: local },
          ),
        ).resolves.toMatchObject({ legacyResult: snapshot });
        const wire = await dispatcher.query(
          'core.chat.transcript.page',
          { scope: { ...workspace, chatId: chat.chatId } },
          { caller: local },
        );
        expect(JSON.stringify(wire)).not.toContain(
          JSON.stringify(saved).slice(1, -1),
        );
        const page = await port.getTranscriptPage(chat);
        expect(page.messages.map((row) => row.id)).toEqual([
          'prompt',
          'answer',
        ]);
        expect(JSON.stringify(page)).not.toContain('/private/host');
        expect(page.messages[1]?.blocks).toMatchObject([
          { type: 'text', text: 'hello' },
          { type: 'image', path: saved, alt: 'Saved' },
          {
            type: 'image',
            path: '',
            alt: 'Inline',
            dataUrl: 'data:image/png;base64,AAAA',
          },
          {
            type: 'file_references',
            references: [{ absolutePath: '', displayPath: 'host.txt' }],
          },
        ]);
        await expect(
          dispatcher.queryChatTranscriptSearchForLegacyIpc(
            {
              scope: { ...workspace, chatId: chat.chatId },
              query: 'portsearch',
            },
            { caller },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(
          dispatcher.queryChatTranscriptPageForLegacyIpc(
            { scope: { ...workspace, chatId: chat.chatId } },
            { caller: local },
          ),
        ).resolves.toMatchObject({ legacyResult: page });
        await expect(
          port.searchTranscript({
            ...chat,
            query: 'portsearch',
            requestId: 'find',
          }),
        ).resolves.toMatchObject({ totalCount: 1 });
        await expect(
          port.getTranscriptBlocks?.({
            ...chat,
            messageId: 'answer',
            limit: 1,
          }),
        ).resolves.toMatchObject({ blocks: [{ type: 'text', text: 'hello' }] });
        await expect(
          port.readTranscriptContent?.({
            ...chat,
            messageId: 'answer',
            blockOrdinal: 0,
            field: 'text',
            fieldSource: 'logical',
            requestId: 'content',
            offset: 1,
            limit: 4,
          }),
        ).resolves.toMatchObject({ text: 'ello', byteLength: 5 });
        const request = {
          ...pair,
          schemaVersion: 1 as const,
          commandId: 'rename-port',
          command: {
            type: 'chat.patch_tab_settings' as const,
            tabId: chat.chatId,
            patch: { customTitle: 'New title' },
          },
        };
        await expect(port.command(request)).resolves.toMatchObject({
          outcome: 'applied',
        });
        await expect(port.command(request)).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        const ipc = createChatCommandDispatchOptions(port, dispatcher, {
          ...local,
          grants: ['core.chat.read', 'core.chat.write'],
        });
        await expect(
          dispatchChatCommandForLegacyIpc(request, ipc),
        ).resolves.toMatchObject({ outcome: 'already_applied' });
        await expect(
          dispatchChatCommandForLegacyIpc(
            {
              ...request,
              commandId: 'needs-provider',
              command: {
                type: 'chat.send_message',
                chatId: chat.chatId,
                userMessageId: 'unsent',
                text: 'Requires provider launch',
              },
            },
            ipc,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        const registration = jest
          .spyOn(ipcRegistration, 'registerIpcHandler')
          .mockImplementation(() => undefined);
        const pin = jest.fn();
        const sender = { id: 42, isDestroyed: (): boolean => false };
        const invoke = async (
          channel: string,
          value: unknown,
        ): Promise<unknown> => {
          const handler = registration.mock.calls.find(
            ([id]) => id === channel,
          )?.[1];
          if (!handler) throw new Error('Missing chat IPC handler');
          return await Reflect.apply(handler, undefined, [{ sender }, value]);
        };
        const unregister = registerWindowChatState(null, () => [], {
          dispatcher,
          resolveCaller: () => ({
            ...local,
            grants: ['core.chat.read', 'core.chat.write'],
          }),
          installScopePinProvider: pin,
        });
        try {
          expect(pin).not.toHaveBeenCalled();
          await expect(
            invoke(IPC_CHANNELS.chatGetState, pair),
          ).resolves.toMatchObject({ revision: snapshot.revision + 1 });
          await expect(
            invoke(IPC_CHANNELS.chatCommand, request),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
        } finally {
          unregister();
          registration.mockRestore();
        }
        const after = await port.getState(pair);
        expect(after.revision).toBe(snapshot.revision + 1);
        expect(after.tabsFile.tabs[0]).toMatchObject({
          title: 'Stored',
          customTitle: 'New title',
        });
        await expect(
          port.command(
            { ...request, commandId: 'remote' },
            { remoteController: true },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        const beforeEdit = after.tabsFile.tabs[0]?.transcript;
        if (!beforeEdit) throw new Error('Missing transcript before edit');
        await repository.transact(
          pair,
          [
            {
              type: 'messages.replaced',
              chatId: chat.chatId,
              messages: [
                {
                  id: 'prompt',
                  role: 'user',
                  timestamp: 1,
                  blocks: [{ type: 'text', text: 'replacement' }],
                },
                {
                  id: 'answer',
                  role: 'assistant',
                  timestamp: 2,
                  blocks: [{ type: 'text', text: 'hello' }],
                },
              ],
              removedMessageIds: [],
            },
          ],
          {
            source: 'renderer-command',
            mutationId: 'edit-port',
            fullTranscript: true,
            chatIds: [chat.chatId],
          },
        );
        const edited = (await port.getState(pair)).tabsFile.tabs[0]?.transcript;
        if (!edited) throw new Error('Missing transcript after edit');
        expect(beforeEdit.committedMessageCount).toBe(2);
        expect(edited.committedMessageCount).toBe(
          beforeEdit.committedMessageCount,
        );
        expect(edited.transcriptRevision).toBeGreaterThan(
          beforeEdit.transcriptRevision,
        );
        expect(transcriptSearchContentKey(edited)).not.toBe(
          transcriptSearchContentKey(beforeEdit),
        );
        await expect(
          port.searchTranscript({
            ...chat,
            query: 'portsearch',
            requestId: 'edited',
          }),
        ).resolves.toMatchObject({ totalCount: 0 });
        await expect(
          port.searchTranscript({
            ...chat,
            query: 'replacement',
            requestId: 'new',
          }),
        ).resolves.toMatchObject({ totalCount: 1 });
        expect(main).not.toHaveBeenCalled();
      } finally {
        await dispatcher.shutdown();
        await repository.drainAll();
        releasePorts();
        releaseRows();
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('CAN-9199 read+state batch on the daemon under the agent host flip', () => {
  const local = {
    ...caller,
    principalId: 'local-desktop-user',
    interfaceKind: 'desktop' as const,
    clientInstanceId: 'electron-web-contents:43',
  };
  const pair = {
    projectId: 'ws-readstate',
    worktreeId: '22222222-2222-4222-8222-222222222222',
  };
  const chatId = 'readstate-chat';
  const workspace = {
    workspaceId: pair.projectId,
    worktreeId: pair.worktreeId,
  };
  const chatScope = { ...workspace, chatId };
  const usage = {
    contextTokens: 500,
    contextWindow: 200000,
    maxOutputTokens: 8192,
    inputTokens: 120,
    outputTokens: 45,
    cacheReadInputTokens: 10,
    cacheCreationInputTokens: 0,
    totalCostUsd: 0.02,
    durationMs: 1200,
    durationApiMs: 900,
    numTurns: 2,
    model: 'claude-sonnet-4-5',
  };
  const sha = 'a'.repeat(64);

  it('keeps the compiled route in process for every op of the batch', async () => {
    const { selectAgentHostRoute } =
      await import('@canopy/desktop-shared/node/agent-host-route/selector');
    expect(selectAgentHostRoute()).toBe('in_process');
  });

  it('serves all 10 read+state ops from real daemon handlers over a V2 scope, keeping session durations and never opening main state', async () => {
    await jest.isolateModulesAsync(async () => {
      const { installDaemonChatHostPorts } =
        await import('../../../../../core-daemon/src/chat-host-ports');
      const { installDaemonWorktreeRowSource } =
        await import('../../../../../core-daemon/src/worktree-row-source');
      const { createDaemonChatReadsModule } =
        await import('../../../../../core-daemon/src/chat-host-reads');
      const { createDaemonChatContentReadsModule } =
        await import('../../../../../core-daemon/src/chat-host-reads-content');
      const { createDaemonChatEvents } =
        await import('../../../../../core-daemon/src/chat-host-events');
      const { ChatStateV2Repository } =
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
      const { AGENT_HOST_NAMESPACES } =
        await import('@canopy/core-runtime/node/agent/hosting');
      const { STORAGE_OWNERSHIP } =
        await import('@canopy/core-runtime/storage');
      const { selectAgentHostRoute } =
        await import('@canopy/desktop-shared/node/agent-host-route/selector');
      const { CORE_QUERY_DEFINITIONS } =
        await import('@canopy/protocol/canopy-core');
      const namespaces = new Set<string>(AGENT_HOST_NAMESPACES);
      const ownership: StorageOwnershipRow[] = [
        ...STORAGE_OWNERSHIP.filter((row) => !namespaces.has(row.id)),
        ...AGENT_HOST_NAMESPACES.map(
          (id): StorageOwnershipRow => ({
            id,
            transitionOwner: 'daemon',
            currentWriters: ['daemon'],
            schemaVersion: 1,
            backupPolicy: 'required_before_flip',
          }),
        ),
      ];
      const route = (): AgentHostRoute => selectAgentHostRoute(ownership);
      expect(route()).toBe('daemon');
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'chat-readstate-')),
      );
      const dir = join(dataRoot, 'workspaces', pair.projectId);
      await mkdir(dir, { recursive: true });
      const createdAt = '2026-12-13T00:00:00.000Z';
      await writeFile(
        join(dir, 'workspace.json'),
        JSON.stringify({ version: 1, id: pair.projectId, type: 'single-repo' }),
      );
      await writeFile(
        join(dir, 'worktrees.json'),
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: pair.worktreeId,
              storageKey: 'wt-readstate',
              displayName: 'wt-readstate',
              branchName: 'main',
              createdAt,
            },
          ],
        }),
      );
      const releaseRows = installDaemonWorktreeRowSource(dataRoot);
      const releasePorts = installDaemonChatHostPorts({
        dataRoot,
        toolsNamespace: 'canopy',
      });
      let eventId = 0;
      const events = createDaemonChatEvents({
        createId: () => `readstate-event-${++eventId}`,
      });
      const repository = new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: ownership,
        enableFormat4: true,
        onCommit: (commit): void => events.publish(commit),
      });
      const options = {
        getRepository: (): typeof repository => repository,
        dataRoot,
        ownership,
        beginEventsSnapshot: (scope: {
          projectId: string;
          worktreeId: string;
        }): ReturnType<typeof events.beginSnapshot> =>
          events.beginSnapshot(scope),
      };
      const handlers: Record<string, unknown> = {
        ...createDaemonChatReadsModule(options).handlers.queries,
        ...createDaemonChatContentReadsModule(options).handlers.queries,
      };
      const context = {
        caller: local,
        requestId: 'readstate',
        metadata: {},
        signal: new AbortController().signal,
      };
      const reached: string[] = [];
      type ServedRead<Name extends keyof typeof CORE_QUERY_DEFINITIONS> = (
        params: CanopyQueryParams<Name>,
        attempt: { markReached(): void },
        signal?: AbortSignal,
      ) => Promise<CanopyQueryResult<Name>>;
      const served =
        <Name extends keyof typeof CORE_QUERY_DEFINITIONS>(
          name: Name,
        ): ServedRead<Name> =>
        async (
          params: CanopyQueryParams<Name>,
          attempt: { markReached(): void },
          signal?: AbortSignal,
        ): Promise<CanopyQueryResult<Name>> => {
          attempt.markReached();
          reached.push(name);
          const handler = handlers[name];
          if (typeof handler !== 'function')
            throw new Error(`No daemon handler for ${name}`);
          const raw: unknown = await Reflect.apply(handler, undefined, [
            params,
            { ...context, signal: signal ?? context.signal },
          ]);
          return CORE_QUERY_DEFINITIONS[name].result.parse(
            raw,
          ) as unknown as CanopyQueryResult<Name>;
        };
      const main = jest.fn(() => {
        throw new Error('opened main state');
      });
      const dispatcher = createDesktopRuntime({
        getChatStatePort: main,
        chatServices: { getPort: main },
        chatStateReadRoute: {
          route,
          daemon: {
            snapshot: served('core.chat.snapshot.get'),
            list: served('core.chat.list'),
            transcriptSearch: served('core.chat.transcript.search'),
            transcriptPage: served('core.chat.transcript.page'),
            transcriptBlocksPage: served('core.chat.transcript.blocks.page'),
          },
        },
        chatContentReadRoute: {
          route,
          daemon: {
            contentRead: served('core.chat.content.read'),
            toolOutputRead: served('core.chat.toolOutput.read'),
            visualRead: served('core.chat.visual.read'),
            directoryList: served('core.chat.directory.list'),
            sendReceipt: served('core.chat.send.receipt'),
          },
        },
        chatEventsRoute: {
          route,
          platform: () => 'win32',
          daemon: {
            open: async (params, { signal, onFrame }, attempt) => {
              attempt.markReached();
              reached.push('core.chat.events');
              type Frame = Parameters<typeof onFrame>[0];
              let sequence = 0;
              const next = (): CanopyStreamCursor => ({
                daemonEpoch: 'readstate',
                sequence: ++sequence,
              });
              const ended = (
                cursor: CanopyStreamCursor,
                outcome: 'completed' | 'cancelled' | 'error',
                error: unknown,
              ): void =>
                onFrame({
                  kind: 'end',
                  cursor,
                  outcome,
                  error: error ?? null,
                } as Frame);
              // The chat host's own stream open, as the daemon's
              // core.chat.events handler calls it.
              const close = await events.open(
                params,
                { ...context, signal },
                {
                  buffered: () => 0,
                  emit: (item, onCursorAssigned) => {
                    const cursor = next();
                    onCursorAssigned?.(cursor);
                    onFrame({ kind: 'item', cursor, item });
                    return cursor;
                  },
                  emitAt: (cursor, item) => {
                    onFrame({ kind: 'item', cursor, item });
                    return cursor;
                  },
                  end: (outcome, error) => ended(next(), outcome, error),
                  endAt: (cursor, outcome, error) =>
                    ended(cursor, outcome, error),
                },
              );
              return { close };
            },
          },
        },
      });
      try {
        await repository.transact(
          pair,
          [
            {
              type: 'tab.created',
              tab: {
                id: chatId,
                title: 'Read state',
                providerType: 'claude',
                model: 'claude-sonnet-4-5',
                createdAt,
                usage,
                messages: [
                  {
                    id: 'ask',
                    role: 'user',
                    timestamp: 1,
                    blocks: [{ type: 'text', text: 'readstate question' }],
                  },
                  {
                    id: 'reply',
                    role: 'assistant',
                    timestamp: 2,
                    blocks: [{ type: 'text', text: 'readstate answer' }],
                  },
                ],
              },
            },
          ],
          { source: 'renderer-command', mutationId: 'seed-readstate' },
        );
        // core.chat.snapshot.get: the canonical tab keeps both durations,
        // and so does the legacy window snapshot built from it.
        const snapshot = await dispatcher.query(
          'core.chat.snapshot.get',
          {
            scope: workspace,
          },
          { caller: local },
        );
        expect(snapshot.tabs.items).toMatchObject([
          {
            chatId,
            usage: { durationMs: 1200, durationApiMs: 900, numTurns: 2 },
          },
        ]);
        const port = dispatcher.daemonChatStatePort;
        if (!port) throw new Error('No daemon chat port');
        const legacy = await port.getState(pair);
        expect(legacy.tabsFile.tabs[0]?.usage).toEqual(usage);

        // core.chat.list
        await expect(
          dispatcher.query(
            'core.chat.list',
            { scope: workspace },
            { caller: local },
          ),
        ).resolves.toMatchObject({ items: [{ chatId }] });

        // core.chat.transcript.page and core.chat.transcript.blocks.page
        const page = await dispatcher.query(
          'core.chat.transcript.page',
          {
            scope: chatScope,
          },
          { caller: local },
        );
        expect(page.messages.map(({ id }) => id)).toEqual(['ask', 'reply']);
        await expect(
          dispatcher.query(
            'core.chat.transcript.blocks.page',
            {
              scope: chatScope,
              messageId: 'reply',
              limit: 1,
            },
            { caller: local },
          ),
        ).resolves.toMatchObject({
          blocks: [{ type: 'text', text: 'readstate answer' }],
        });

        // core.chat.content.read
        await expect(
          dispatcher.query(
            'core.chat.content.read',
            {
              scope: chatScope,
              messageId: 'reply',
              blockOrdinal: 0,
              field: 'text',
              fieldSource: 'logical',
              offset: 10,
              limit: 6,
            },
            { caller: local },
          ),
        ).resolves.toMatchObject({ text: 'answer' });

        // core.chat.directory.list
        await expect(
          dispatcher.query(
            'core.chat.directory.list',
            { scope: workspace },
            { caller: local },
          ),
        ).resolves.toMatchObject({ live: [{ chatId }] });

        // core.chat.send.receipt: no such send was committed.
        await expect(
          dispatcher.query(
            'core.chat.send.receipt',
            {
              scope: chatScope,
              commandId: 'never-sent',
            },
            { caller: local },
          ),
        ).resolves.toEqual({ outcome: 'missing' });

        // core.chat.toolOutput.read and core.chat.visual.read: the daemon
        // answers a reference the chat does not hold with a typed refusal.
        await expect(
          dispatcher.query(
            'core.chat.toolOutput.read',
            {
              scope: chatScope,
              messageId: 'reply',
              toolUseId: 'tool-1',
              reference: {
                version: 1,
                artifactId: `sha256-v1-${sha}`,
                byteLength: 4,
                sha256: sha,
                encoding: 'utf-8',
                mediaType: 'text/plain',
              },
              offset: 0,
              limit: 4,
            },
            { caller: local },
          ),
        ).rejects.toHaveProperty('payload.kind');
        await expect(
          dispatcher.query(
            'core.chat.visual.read',
            {
              scope: chatScope,
              messageId: 'reply',
              toolUseId: 'tool-1',
              reference: {
                version: 1,
                visualId: 'vis_12345678-1234-4123-8123-123456789abc',
                artifactId: `sha256-v1-${sha}`,
                byteLength: 4,
                sha256: sha,
                mediaType: 'text/html',
                title: 'Visual',
                maxHeight: 400,
              },
              offset: 0,
              limit: 4,
            },
            { caller: local },
          ),
        ).rejects.toHaveProperty('payload.kind');

        // core.chat.events: resumes after the snapshot's cursor and delivers
        // the next daemon commit.
        const cursor = snapshot.eventsCursor;
        if (!cursor) throw new Error('Missing snapshot events cursor');
        const opened = await dispatcher.openStream(
          'core.chat.events',
          { scope: pair, cursor },
          { caller: local },
        );
        try {
          const frames = opened.frames[Symbol.asyncIterator]();
          await repository.transact(
            pair,
            [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: { title: 'Renamed' },
              },
            ],
            { source: 'renderer-command', mutationId: 'rename-readstate' },
          );
          const frame = await frames.next();
          expect(frame.value).toMatchObject({
            kind: 'item',
            item: {
              projectId: pair.projectId,
              revision: snapshot.revision + 1,
              changes: expect.arrayContaining([
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: { title: 'Renamed' },
                },
              ]) as unknown,
            },
          });
        } finally {
          opened.close();
        }

        expect(new Set(reached)).toEqual(
          new Set([
            'core.chat.snapshot.get',
            'core.chat.list',
            'core.chat.transcript.page',
            'core.chat.transcript.blocks.page',
            'core.chat.content.read',
            'core.chat.toolOutput.read',
            'core.chat.visual.read',
            'core.chat.directory.list',
            'core.chat.send.receipt',
            'core.chat.events',
          ]),
        );
        expect(main).not.toHaveBeenCalled();
      } finally {
        await dispatcher.shutdown();
        events.close();
        await repository.drainAll();
        releasePorts();
        releaseRows();
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('CAN-9199 transcript search and attachment previews on the daemon route', () => {
  const searchParams = { scope, query: 'needle' };
  const found = { matches: [], totalCount: 0 };
  const windowCaller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const],
  };
  const relayCaller = {
    ...windowCaller,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:main-1',
  };
  const featureCaller = {
    ...windowCaller,
    clientInstanceId: 'desktop-main:chat-state-port',
  };
  const bridgeCaller = {
    ...windowCaller,
    principalId: 'remote-device:phone-1',
    clientInstanceId: 'remote-bridge:3',
  };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const preview = {
    mediaType: 'image/png' as const,
    data: PNG.toString('base64'),
    byteLength: PNG.byteLength,
  };
  const previewParams = { scope, messageId: 'message-1', path: '/a/pic.png' };

  function searchRuntime(): {
    dispatcher: ReturnType<typeof createDesktopRuntime>;
    transcriptSearch: jest.Mock;
  } {
    const transcriptSearch = jest.fn(
      (_params, attempt: { markReached(): void }) => {
        attempt.markReached();
        return Promise.resolve(found);
      },
    );
    const dispatcher = createDesktopRuntime({
      chatStateReadRoute: {
        route: () => 'daemon',
        daemon: {
          snapshot: jest.fn(),
          list: jest.fn(),
          transcriptPage: jest.fn(),
          transcriptBlocksPage: jest.fn(),
          transcriptSearch,
        },
      },
    });
    return { dispatcher, transcriptSearch };
  }

  it('routes search for main windows, relay surfaces and main features, and refuses a bridge or unknown caller before the daemon', async () => {
    const { dispatcher, transcriptSearch } = searchRuntime();
    try {
      for (const admitted of [windowCaller, relayCaller, featureCaller])
        await expect(
          dispatcher.query('core.chat.transcript.search', searchParams, {
            caller: admitted,
          }),
        ).resolves.toEqual(found);
      expect(transcriptSearch).toHaveBeenCalledTimes(3);
      transcriptSearch.mockClear();
      for (const refused of [
        bridgeCaller,
        caller,
        { ...featureCaller, grants: ['core.chat.read', 'core.chat.write'] },
      ])
        await expect(
          dispatcher.query('core.chat.transcript.search', searchParams, {
            caller: refused as typeof windowCaller,
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      expect(transcriptSearch).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('hands the renderer cancel to the daemon read as an aborted signal', async () => {
    const transcriptSearch = jest.fn(
      (
        _params,
        attempt: { markReached(): void },
        signal?: AbortSignal,
      ): Promise<typeof found> => {
        attempt.markReached();
        return new Promise((_resolve, reject) =>
          signal?.addEventListener('abort', () =>
            reject(
              new CanopyClientError({
                kind: 'cancelled',
                message: 'Cancelled.',
                retry: { kind: 'never' },
              }),
            ),
          ),
        );
      },
    );
    const dispatcher = createDesktopRuntime({
      chatStateReadRoute: {
        route: () => 'daemon',
        daemon: {
          snapshot: jest.fn(),
          list: jest.fn(),
          transcriptPage: jest.fn(),
          transcriptBlocksPage: jest.fn(),
          transcriptSearch,
        },
      },
    });
    try {
      const controller = new AbortController();
      const pending = dispatcher.query(
        'core.chat.transcript.search',
        searchParams,
        { caller: windowCaller, signal: controller.signal },
      );
      while (transcriptSearch.mock.calls.length === 0)
        await new Promise((resolve) => setTimeout(resolve, 5));
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      const signal: unknown = transcriptSearch.mock.calls[0]?.[2];
      expect(signal instanceof AbortSignal && signal.aborted).toBe(true);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('opens only read sessions, and refuses a daemon whose search does not honor the cancel', async () => {
    const sessions: Array<{ id: string; grants: readonly string[] }> = [];
    let revision: number | undefined = 1;
    const query = jest.fn(() => Promise.resolve(found));
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../daemon-chat-session', () => ({
        openDaemonChatSession: (
          id: string,
          grants: readonly string[],
        ): Promise<unknown> => {
          sessions.push({ id, grants });
          return Promise.resolve({
            manifest: {
              schemaRevisions: new Map(
                revision === undefined
                  ? []
                  : [['core.chat.transcript.search', revision]],
              ),
            },
            query,
          });
        },
      }));
      const route = await import('../daemon-chat-route');
      const inProcess = jest.fn();
      const guard: ChatScopeGuard = (_scope, run) => run();
      const reads = route.routeChatStateQueries(
        {
          'core.chat.snapshot.get': inProcess,
          'core.chat.list': inProcess,
          'core.chat.transcript.search': inProcess,
          'core.chat.transcript.page': inProcess,
          'core.chat.transcript.blocks.page': inProcess,
        },
        guard,
        { route: () => 'daemon' },
      );
      const context = {
        requestId: 'search-1',
        caller: windowCaller,
        metadata: {},
        signal: new AbortController().signal,
      };
      await expect(
        reads['core.chat.transcript.search'](searchParams, context),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          retry: { kind: 'after_refresh' },
        },
      });
      expect(query).not.toHaveBeenCalled();
      revision = 2;
      await expect(
        reads['core.chat.transcript.search'](searchParams, context),
      ).resolves.toEqual(found);
      const previewRead = route.routeChatAttachmentPreviewQuery(
        inProcess,
        guard,
        () => Promise.resolve('shown'),
        { route: () => 'daemon' },
      );
      query.mockResolvedValueOnce(preview as never);
      await expect(
        previewRead(previewParams, { ...context, caller: bridgeCaller }),
      ).resolves.toEqual(preview);
      expect(query).toHaveBeenLastCalledWith(
        'core.chat.attachmentPreview.bytes',
        { ...previewParams, scope },
        expect.anything(),
      );
      expect(inProcess).not.toHaveBeenCalled();
    });
    expect(sessions.map(({ id }) => id).sort()).toEqual([
      'electron-main:chat-attachment-preview',
      'electron-main:chat-reads',
      'electron-main:chat-reads',
    ]);
    for (const { grants } of sessions)
      expect(grants).toEqual(['core.chat.read']);
  });

  it('serves a bridge preview from the daemon bytes only once main screens them', async () => {
    const bytes = jest.fn((_params, attempt: { markReached(): void }) => {
      attempt.markReached();
      return Promise.resolve(preview);
    });
    let verdict: 'shown' | 'hidden' | 'unavailable' = 'shown';
    const screen = jest.fn(() => Promise.resolve(verdict));
    const dispatcher = createDesktopRuntime({
      chatServices: {
        getPort: () => null,
        screenAttachmentPreview: screen,
      },
      chatAttachmentPreviewRoute: { route: () => 'daemon', daemon: bytes },
    });
    try {
      const read = (
        who: typeof windowCaller,
      ): Promise<CanopyQueryResult<'core.chat.attachmentPreview.read'>> =>
        dispatcher.query('core.chat.attachmentPreview.read', previewParams, {
          caller: who,
        });
      await expect(read(bridgeCaller)).resolves.toEqual(preview);
      expect(screen).toHaveBeenCalledWith(PNG, ['/a/pic.png']);
      verdict = 'hidden';
      await expect(read(bridgeCaller)).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.chat.attachmentPreview.read.refused',
        },
      });
      verdict = 'unavailable';
      await expect(read(bridgeCaller)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      // Only a Remote Control bridge is served; nothing reaches the daemon.
      bytes.mockClear();
      for (const other of [windowCaller, relayCaller, featureCaller])
        await expect(read(other)).rejects.toMatchObject({
          payload: { code: 'core.chat.attachmentPreview.read.refused' },
        });
      expect(bytes).not.toHaveBeenCalled();
      // The daemon's typed refusal reaches the phone's read unchanged.
      verdict = 'shown';
      bytes.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.chat.attachmentPreview.read.notAttachment',
          message: 'The message does not list this attachment.',
          retry: { kind: 'never' },
        }),
      );
      await expect(read(bridgeCaller)).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.chat.attachmentPreview.read.notAttachment',
        },
      });
      // A pairing revoked while the daemon read never receives the picture.
      let paired = true;
      bytes.mockImplementationOnce((_params, attempt) => {
        attempt.markReached();
        paired = false;
        return Promise.resolve(preview);
      });
      await expect(
        serveChatAttachmentPreview(
          {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
            messageId: 'message-1',
            path: '/a/pic.png',
          },
          (params, signal) =>
            dispatcher.query('core.chat.attachmentPreview.read', params, {
              caller: bridgeCaller,
              signal,
            }),
          {
            bridge: { peer: 'phone-1', stillAllowed: () => paired },
            signal: new AbortController().signal,
          },
        ),
      ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('keeps the in-process preview on the compiled route', async () => {
    const bytes = jest.fn();
    const dispatcher = createDesktopRuntime({
      chatServices: { getPort: () => null },
      chatAttachmentPreviewRoute: { daemon: bytes },
    });
    try {
      await expect(
        dispatcher.query('core.chat.attachmentPreview.read', previewParams, {
          caller: bridgeCaller,
        }),
      ).rejects.toBeDefined();
      expect(bytes).not.toHaveBeenCalled();
    } finally {
      await dispatcher.shutdown();
    }
  });
});

describe('CAN-9199 routed chat reads admit only callers main vouches for', () => {
  type Caller = {
    principalId: string;
    clientInstanceId: string;
    authorityId: string;
    interfaceKind: 'desktop' | 'mcp' | 'portal' | 'test';
    grants: string[];
  };
  const desktop = (
    clientInstanceId: string,
    principalId = 'local-desktop-user',
  ): Caller => ({
    principalId,
    clientInstanceId,
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
  });
  const tool = (
    clientInstanceId: string,
    grants = ['core.chat.read'],
  ): Caller => ({
    ...desktop(clientInstanceId),
    interfaceKind: 'mcp',
    grants,
  });
  const STATE = [
    'core.chat.snapshot.get',
    'core.chat.list',
    'core.chat.transcript.search',
    'core.chat.transcript.page',
    'core.chat.transcript.blocks.page',
  ] as const;
  const CONTENT = [
    'core.chat.content.read',
    'core.chat.toolOutput.read',
    'core.chat.visual.read',
    'core.chat.directory.list',
    'core.chat.send.receipt',
  ] as const;
  type Read = (typeof STATE)[number] | (typeof CONTENT)[number];
  const READS: readonly Read[] = [...STATE, ...CONTENT];
  const MAIN_TOOL_READS: readonly Read[] = [
    'core.chat.snapshot.get',
    'core.chat.list',
    'core.chat.transcript.search',
    'core.chat.transcript.page',
    'core.chat.transcript.blocks.page',
    'core.chat.content.read',
  ];
  const PORTAL_READS: readonly Read[] = [
    'core.chat.transcript.page',
    'core.chat.transcript.blocks.page',
    'core.chat.content.read',
  ];
  const sha = 'b'.repeat(64);
  const workspace = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
  const chatScope = { ...workspace, chatId: 'chat-1' };
  const PARAMS: Readonly<Record<Read, unknown>> = {
    'core.chat.snapshot.get': { scope: workspace },
    'core.chat.transcript.search': { scope: chatScope, query: 'needle' },
    'core.chat.list': { scope: workspace },
    'core.chat.transcript.page': { scope: chatScope },
    'core.chat.transcript.blocks.page': {
      scope: chatScope,
      messageId: 'reply',
      limit: 1,
    },
    'core.chat.content.read': {
      scope: chatScope,
      messageId: 'reply',
      blockOrdinal: 0,
      field: 'text',
      offset: 0,
      limit: 4,
    },
    'core.chat.toolOutput.read': {
      scope: chatScope,
      messageId: 'reply',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        artifactId: `sha256-v1-${sha}`,
        byteLength: 4,
        sha256: sha,
        encoding: 'utf-8',
        mediaType: 'text/plain',
      },
      offset: 0,
      limit: 4,
    },
    'core.chat.visual.read': {
      scope: chatScope,
      messageId: 'reply',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        visualId: 'vis_12345678-1234-4123-8123-123456789abc',
        artifactId: `sha256-v1-${sha}`,
        byteLength: 4,
        sha256: sha,
        mediaType: 'text/html',
        title: 'Visual',
        maxHeight: 400,
      },
      offset: 0,
      limit: 4,
    },
    'core.chat.directory.list': { scope: workspace },
    'core.chat.send.receipt': { scope: chatScope, commandId: 'cmd-1' },
  };
  const window: Caller = {
    ...desktop('electron-web-contents:7'),
    grants: ['core.chat.read', 'core.chat.write'],
  };
  const relay = desktop('renderer-relay:main-1', 'local-desktop-renderer:main');
  const feature = desktop('desktop-main:chat-state-port');
  // [label, caller, the reads it is admitted to]
  const CALLERS: ReadonlyArray<readonly [string, Caller, readonly Read[]]> = [
    ['window', window, READS],
    ['relay surface', relay, READS],
    ['main feature', feature, READS],
    ['chat push', desktop('electron-main-chat-push'), []],
    [
      'initiated presentation',
      desktop('electron-main-initiated-presentation'),
      [],
    ],
    [
      'shared artifacts',
      desktop('electron-main-shared-artifacts'),
      ['core.chat.visual.read'],
    ],
    [
      'workflow history',
      desktop('electron-main-workflow-history'),
      ['core.chat.list'],
    ],
    ['agent action', tool('agent-action:chat-1'), MAIN_TOOL_READS],
    [
      'agent action environment',
      tool('agent-action:chat-1', [
        'core.workspace.read',
        'core.worktree.read',
        'core.chat.read',
      ]),
      MAIN_TOOL_READS,
    ],
    ['project discovery', tool('project-discovery-service'), MAIN_TOOL_READS],
    [
      'portal session',
      { ...desktop('portal-session:session-1'), interfaceKind: 'portal' },
      PORTAL_READS,
    ],
    ['remote bridge', desktop('remote-bridge:3', 'remote-device:phone-1'), []],
    [
      'remote session',
      desktop('remote-session:phone-1', 'remote-device:phone-1'),
      [],
    ],
    ['unknown test caller', caller, []],
    [
      'main feature with a write grant',
      { ...feature, grants: ['core.chat.read', 'core.chat.write'] },
      [],
    ],
    [
      'agent action with a write grant',
      tool('agent-action:chat-1', ['core.chat.read', 'core.chat.write']),
      [],
    ],
    [
      'portal shape on the desktop interface',
      desktop('portal-session:session-1'),
      [],
    ],
    ['unnamed main consumer', desktop('electron-main-something-else'), []],
  ];
  const UNSERVED = {
    payload: {
      kind: 'capability_unavailable',
      message: 'This chat read is not served to this caller.',
    },
  };
  const daemonMiss = (): jest.Mock =>
    jest.fn((_params: unknown, attempt: { markReached(): void }) => {
      attempt.markReached();
      return Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message: 'Not here.',
          retry: { kind: 'never' },
        }),
      );
    });
  function admissionRuntime(): {
    dispatcher: ReturnType<typeof createDesktopRuntime>;
    spies: Record<Read, jest.Mock>;
  } {
    const spies = Object.fromEntries(
      READS.map((read) => [read, daemonMiss()]),
    ) as Record<Read, jest.Mock>;
    const dispatcher = createDesktopRuntime({
      chatStateReadRoute: {
        route: () => 'daemon',
        daemon: {
          snapshot: spies['core.chat.snapshot.get'],
          list: spies['core.chat.list'],
          transcriptSearch: spies['core.chat.transcript.search'],
          transcriptPage: spies['core.chat.transcript.page'],
          transcriptBlocksPage: spies['core.chat.transcript.blocks.page'],
        },
      },
      chatContentReadRoute: {
        route: () => 'daemon',
        daemon: {
          contentRead: spies['core.chat.content.read'],
          toolOutputRead: spies['core.chat.toolOutput.read'],
          visualRead: spies['core.chat.visual.read'],
          directoryList: spies['core.chat.directory.list'],
          sendReceipt: spies['core.chat.send.receipt'],
        },
      },
    });
    return { dispatcher, spies };
  }
  const handlerContext = (who: Caller): never =>
    ({
      requestId: 'req-admit',
      caller: who,
      metadata: {},
      signal: new AbortController().signal,
    }) as never;

  // The daemon sessions main opens, seen where openDaemonChatSession asks
  // for them at call time, so a module registry reset cannot hide them.
  async function spyDaemonSessions(): Promise<{
    opened: jest.Mock;
    restore: () => void;
  }> {
    const access = await import('../electron-daemon-access');
    const opened = jest
      .fn()
      .mockRejectedValue(new Error('no daemon in this test'));
    const files = jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'read-admission-authority',
        canonicalDataRoot: '/unused',
      });
    const connections = jest
      .spyOn(access, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: opened,
        acquire: jest.fn(),
        dispose: jest.fn(),
      });
    return {
      opened,
      restore: (): void => {
        files.mockRestore();
        connections.mockRestore();
      },
    };
  }

  it.each([undefined, 'retry-1'])(
    'CAN-9908 R2 routes only authorized retry Stop (%s) through the scoped daemon session',
    async (expectedUserMessageId) => {
      const { stopDaemonLaunchedTurn } =
        await import('../daemon-chat-send-launch');
      const { stopDaemonChatRetry } =
        await import('../daemon-chat-sessions-route');
      const daemonRoute = {
        route: () => 'daemon' as const,
        platform: () => 'linux' as const,
      };
      const { opened, restore } = await spyDaemonSessions();
      const instruction = jest.fn().mockResolvedValue({ cancelled: true });
      opened.mockResolvedValue({ client: { instruction } });
      const req = {
        projectId: 'p1',
        worktreeId: 'w1',
        chatId: 'retry-chat',
        ...(expectedUserMessageId && { expectedUserMessageId }),
      };
      const deps: Parameters<typeof stopDaemonLaunchedTurn>[1] = {
        caller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
        oneWindow: false,
        ...daemonRoute,
        // The production Stop transport, over the spied daemon session.
        stopRetry: (target) => stopDaemonChatRetry(target, daemonRoute),
        cancelRetry: jest.fn().mockResolvedValue(undefined),
      };
      try {
        await stopDaemonLaunchedTurn(req, { ...deps, caller: () => undefined });
        await stopDaemonLaunchedTurn(req, { ...deps, oneWindow: true });
        // Chats hosted in process: main's own Stop answers, untouched.
        await expect(
          stopDaemonLaunchedTurn(req, { ...deps, route: () => 'in_process' }),
        ).resolves.toBeUndefined();
        expect(deps.cancelRetry).not.toHaveBeenCalled();
        expect(opened).not.toHaveBeenCalled();
        const answer = await stopDaemonLaunchedTurn(req, deps);
        expect(instruction).toHaveBeenCalledWith(
          'core.chat.transientRetry.cancel',
          {
            scope: { workspaceId: 'p1', worktreeId: 'w1' },
            chatId: 'retry-chat',
            stop: expectedUserMessageId ? { expectedUserMessageId } : {},
          },
        );
        expect(answer).toEqual(
          expectedUserMessageId ? { outcome: 'stop_requested' } : {},
        );
      } finally {
        restore();
      }
    },
  );

  const STOP_CHAT = { projectId: 'p1', worktreeId: 'w1', chatId: 'stop-chat' };
  /** A Stop from this computer's own window whose daemon retry Stop fails. */
  function failedRetryStop(inMain: {
    hasTurn: boolean;
    stop: () => Promise<ChatCancelResult>;
  }): {
    refusal: Error;
    stopRetry: jest.Mock;
    stopInMain: jest.Mock;
    warn: jest.Mock;
    deps: Parameters<typeof StopModule.stopDaemonLaunchedTurn>[1] & {
      cancelRetry: jest.Mock;
    };
  } {
    const refusal = new Error('retry stop refused');
    const stopRetry = jest.fn().mockRejectedValue(refusal);
    const stopInMain = jest.fn(inMain.stop);
    const warn = jest.fn();
    return {
      refusal,
      stopRetry,
      stopInMain,
      warn,
      deps: {
        caller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
        oneWindow: false,
        route: () => 'daemon',
        platform: () => 'linux',
        cancelRetry: jest.fn().mockResolvedValue(undefined),
        stopRetry,
        inMain: { hasTurn: () => inMain.hasTurn, stop: stopInMain },
        warn,
      },
    };
  }

  it("CAN-9907 a refused retry Stop with no launch binding runs main's Stop, and is reported when main had no turn to stop", async () => {
    const { stopDaemonLaunchedTurn } =
      await import('../daemon-chat-send-launch');
    // A plain Stop, and main answers it whether or not anything ran.
    const plain = failedRetryStop({
      hasTurn: false,
      stop: () => Promise.resolve({}),
    });
    await expect(stopDaemonLaunchedTurn(STOP_CHAT, plain.deps)).rejects.toBe(
      plain.refusal,
    );
    expect(plain.stopInMain).toHaveBeenCalledTimes(1);
    expect(plain.warn).not.toHaveBeenCalled();
    // A Stop aimed at the retry's own message: main runs another turn.
    const exact = failedRetryStop({
      hasTurn: true,
      stop: () => Promise.resolve({ outcome: 'turn_not_active' }),
    });
    await expect(
      stopDaemonLaunchedTurn(
        { ...STOP_CHAT, expectedUserMessageId: 'retry-1' },
        exact.deps,
      ),
    ).rejects.toBe(exact.refusal);
    expect(exact.stopInMain).toHaveBeenCalledTimes(1);
    // Main's own failure with nothing to stop never hides the refusal.
    const both = failedRetryStop({
      hasTurn: false,
      stop: () => Promise.reject(new Error('main has no chat state')),
    });
    await expect(stopDaemonLaunchedTurn(STOP_CHAT, both.deps)).rejects.toBe(
      both.refusal,
    );
    expect(both.warn).toHaveBeenCalledTimes(1);
  });

  it("CAN-9907 a refused retry Stop never keeps main's Stop from the turn main runs", async () => {
    const { stopDaemonLaunchedTurn } =
      await import('../daemon-chat-send-launch');
    const plain = failedRetryStop({
      hasTurn: true,
      stop: () =>
        Promise.resolve({ resumableTurn: { userMessageId: 'main-1' } }),
    });
    await expect(
      stopDaemonLaunchedTurn(STOP_CHAT, plain.deps),
    ).resolves.toEqual({ resumableTurn: { userMessageId: 'main-1' } });
    expect(plain.stopInMain).toHaveBeenCalledTimes(1);
    expect(plain.warn).toHaveBeenCalledWith(
      '[chat-stop] Daemon retry stop failed',
      plain.refusal,
    );
    const exact = failedRetryStop({
      hasTurn: true,
      stop: () => Promise.resolve({ outcome: 'stop_requested' }),
    });
    await expect(
      stopDaemonLaunchedTurn(
        { ...STOP_CHAT, expectedUserMessageId: 'main-1' },
        exact.deps,
      ),
    ).resolves.toEqual({ outcome: 'stop_requested' });
    // Main's turn that would not stop is what the person must hear about.
    const stuck = new Error('main could not stop');
    const failed = failedRetryStop({
      hasTurn: true,
      stop: () => Promise.reject(stuck),
    });
    await expect(stopDaemonLaunchedTurn(STOP_CHAT, failed.deps)).rejects.toBe(
      stuck,
    );
  });

  it.each([
    ['a Pipeline Assistant chat', PIPELINE_EDITOR_PROJECT_ID, 'w1'],
    [
      'a workflow assistant chat',
      PIPELINE_EDITOR_PROJECT_ID,
      'wf-11111111-1111-4111-8111-111111111111',
    ],
    ['a workflow archive scope', 'p1', 'wf-legacy-quarantine-v1'],
  ])(
    "CAN-9907 a Stop in %s is main's alone: the daemon refuses those scopes and is not asked",
    async (_label, projectId, worktreeId) => {
      const { stopDaemonLaunchedTurn } =
        await import('../daemon-chat-send-launch');
      const { deps, stopRetry, stopInMain } = failedRetryStop({
        hasTurn: true,
        stop: () => Promise.resolve({}),
      });
      const target = { projectId, worktreeId, chatId: 'stop-chat' };
      for (const extra of [{}, { expectedUserMessageId: 'main-1' }])
        // Undefined: the handler goes on to main's Stop itself, once.
        await expect(
          stopDaemonLaunchedTurn({ ...target, ...extra }, deps),
        ).resolves.toBeUndefined();
      expect(deps.cancelRetry).not.toHaveBeenCalled();
      expect(stopRetry).not.toHaveBeenCalled();
      expect(stopInMain).not.toHaveBeenCalled();
    },
  );

  it('forwards each state and content read only for its admitted callers and refuses every other caller before the daemon', async () => {
    const { dispatcher, spies } = admissionRuntime();
    try {
      for (const [label, who, admitted] of CALLERS)
        for (const read of READS) {
          spies[read].mockClear();
          const error = await dispatcher
            .query(read, PARAMS[read] as never, { caller: who as never })
            .catch((caught: unknown) => caught);
          const served = admitted.includes(read);
          expect({ label, read, error }).toMatchObject({
            label,
            read,
            error: served ? { payload: { kind: 'not_found' } } : UNSERVED,
          });
          expect({ label, read, calls: spies[read].mock.calls.length }).toEqual(
            {
              label,
              read,
              calls: served ? 1 : 0,
            },
          );
        }
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('routes every read the state and content tables hold through a caller check', async () => {
    const { routeChatStateQueries, routeChatContentQueries } =
      await import('../daemon-chat-route');
    const inProcess = jest.fn();
    const guard = <T>(_scope: unknown, run: () => Promise<T>): Promise<T> =>
      run();
    const miss = daemonMiss();
    const state = routeChatStateQueries(
      new Proxy({}, { get: (): jest.Mock => inProcess }) as never,
      guard,
      {
        route: () => 'daemon',
        daemon: {
          snapshot: miss,
          list: miss,
          transcriptSearch: miss,
          transcriptPage: miss,
          transcriptBlocksPage: miss,
        },
      },
    );
    const content = routeChatContentQueries(
      new Proxy({}, { get: (): jest.Mock => inProcess }) as never,
      guard,
      {
        route: () => 'daemon',
        daemon: {
          contentRead: miss,
          toolOutputRead: miss,
          visualRead: miss,
          directoryList: miss,
          sendReceipt: miss,
        },
      },
    );
    const routed = { ...state, ...content } as Record<
      string,
      (params: unknown, context: never) => Promise<unknown>
    >;
    expect(Object.keys(routed).sort()).toEqual([...READS].sort());
    for (const [name, handler] of Object.entries(routed))
      await expect(
        handler(PARAMS[name as Read], handlerContext(caller)),
      ).rejects.toMatchObject(UNSERVED);
    expect(miss).not.toHaveBeenCalled();
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('opens core.chat.events on the daemon only for windows, relay surfaces, main features, the chat push and initiated presentation', async () => {
    const { createChatEventsRoute } =
      await import('../daemon-chat-events-route');
    const open = jest.fn(
      (
        _params: unknown,
        _options: unknown,
        attempt: { markReached(): void },
      ) => {
        attempt.markReached();
        return Promise.resolve({ close: jest.fn() });
      },
    );
    const route = createChatEventsRoute({
      route: () => 'daemon',
      platform: () => 'win32',
      daemon: { open },
    });
    const sink = {
      buffered: (): number => 0,
      emit: jest.fn(),
      emitAt: jest.fn(),
      end: jest.fn(),
      endAt: jest.fn(),
    } as never;
    const EVENT_READERS = new Set([
      'window',
      'relay surface',
      'main feature',
      'chat push',
      'initiated presentation',
    ]);
    for (const [label, who] of CALLERS) {
      open.mockClear();
      const outcome = await route
        .open(
          {
            scope: { projectId: 'project-1', worktreeId: 'worktree-1' },
          },
          handlerContext(who),
          sink,
          () => undefined,
        )
        .then((close) => {
          close();
          return 'opened';
        })
        .catch((caught: unknown) => caught);
      const served = EVENT_READERS.has(label);
      expect({ label, outcome }).toMatchObject({
        label,
        outcome: served ? 'opened' : UNSERVED,
      });
      expect({ label, calls: open.mock.calls.length }).toEqual({
        label,
        calls: served ? 1 : 0,
      });
    }
  });

  it('reads core.chat.archive.get on the daemon only for windows, relay surfaces and main features', async () => {
    const { opened, restore } = await spyDaemonSessions();
    try {
      const { routeChatArchiveGetQuery } =
        await import('../daemon-chat-archive-route');
      const read = routeChatArchiveGetQuery({ route: () => 'daemon' });
      const ARCHIVE_READERS = new Set([
        'window',
        'relay surface',
        'main feature',
      ]);
      for (const [label, who] of CALLERS) {
        opened.mockClear();
        const error = await Promise.resolve(
          read(
            {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
            },
            handlerContext(who),
          ),
        ).catch((caught: unknown) => caught);
        const served = ARCHIVE_READERS.has(label);
        if (served)
          expect({ label, error }).not.toMatchObject({
            label,
            error: UNSERVED,
          });
        else expect({ label, error }).toMatchObject({ label, error: UNSERVED });
        expect({ label, calls: opened.mock.calls.length }).toEqual({
          label,
          calls: served ? 1 : 0,
        });
      }
    } finally {
      restore();
    }
  });

  it('forwards every admitted read and the events stream on read-only sessions, never on a chat write grant', async () => {
    const { opened, restore } = await spyDaemonSessions();
    const dispatcher = createDesktopRuntime({
      chatStateReadRoute: { route: () => 'daemon' },
      chatContentReadRoute: { route: () => 'daemon' },
    });
    try {
      for (const read of READS)
        await dispatcher
          .query(read, PARAMS[read] as never, { caller: window as never })
          .catch(() => undefined);
      const { createChatEventsRoute } =
        await import('../daemon-chat-events-route');
      await createChatEventsRoute({
        route: () => 'daemon',
        platform: () => 'linux',
      })
        .open(
          {
            scope: { projectId: 'project-1', worktreeId: 'worktree-1' },
          },
          handlerContext(window),
          {} as never,
          () => undefined,
        )
        .catch(() => undefined);
      expect(opened.mock.calls.length).toBe(READS.length + 1);
      for (const [descriptor] of opened.mock.calls as Array<
        [{ clientInstanceId: string; grants: readonly string[] }]
      >) {
        expect([
          'electron-main:chat-reads',
          'electron-main:chat-events',
        ]).toContain(descriptor.clientInstanceId);
        expect(descriptor.grants).toEqual(['core.chat.read']);
      }
    } finally {
      restore();
      await dispatcher.shutdown();
    }
  });
});
