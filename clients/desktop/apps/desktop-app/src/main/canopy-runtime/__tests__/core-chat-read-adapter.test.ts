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
  RENDERER_RELAY_SURFACES,
  relayAllows,
} from '../renderer-relay/surface-allowlist';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { setChatScopeSealedStorageForTesting } from '../../lib/chat-scope-file-codec';
import {
  getWorkflowAttachmentStore,
  setWorkflowAttachmentOwnersForTesting,
} from '../../pipeline-editor/workflow-attachments';
import { createWorkflowSealedStorage } from '../../pipeline-editor/workflow-sealed-storage';
import { setWorkflowScopeOwnerSourcesForTesting } from '../../pipeline-editor/workflow-scope-access';
import type {
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatToolOutputResponse,
  ChatTranscriptBlocksRequest,
  ChatTranscriptBlocksPage,
  ChatTranscriptContentRequest,
} from '@canopy/desktop-shared/types';
import {
  type CoreChatTranscriptBlocksPageResult,
  CoreChatContentReadResultSchema,
  CoreChatSendReceiptParamsSchema,
  CoreChatSendReceiptResultSchema,
  CoreChatTranscriptPageResultSchema,
  CoreChatTranscriptBlocksPageResultSchema,
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
} from '@canopy/protocol/canopy-core';
import { IdentifierValidationError } from '../../lib/identifier-validation-error';
import { createDesktopRuntime } from '../desktop-runtime';
import { ChatVisualReadError } from '../../lib/chat-visual-read-errors';

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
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
      turns: [
        {
          id: 'turn-1',
          start: 0,
          end: 2,
          complete: true,
          finalMessageIds: ['message-1'],
          outcomes: { blocked: 1, failed: 2 },
          deniedToolUseIds: ['denied-tool'],
          files: [{ path: '/local/deliverable.md', state: 'ready' }],
        },
      ],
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
    });
    expect(page.canonicalResult.turns?.[0]).toHaveProperty('outcomes', {
      blocked: 1,
      failed: 2,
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
