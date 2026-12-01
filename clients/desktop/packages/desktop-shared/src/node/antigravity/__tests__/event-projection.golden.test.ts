// Golden (VIEW-03, CHAT-03): the main Antigravity session, the delegate
// runner and the pipeline runner build their ACP projection from one factory,
// so native tool arguments and MCP names render identically on every surface.
// A runner with no MCP routes still renders native tools and leaves MCP titles
// raw; configured secrets are masked exactly as a direct projection masks them.
// A native tool the host denied renders the denial text as its failed result,
// since ACP cannot carry the reason back and the runtime reports empty output;
// the authorizer supplies that text for user, plan-mode and fail-closed denials.
import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { AcpPermissionRequest } from '@canopy/desktop-shared/node/acp';
import {
  FAIL_CLOSED_MESSAGE,
  userDeniedMessage,
} from '@canopy/protocol/approvals';
import type * as toolChecks from '../../approvals/tool-checks';
import { approvalCheckForClaudeTool } from '../../approvals/tool-checks';
import { CursorEventProjection } from '../../cursor/events';
import { createAntigravityEventProjection } from '../event-projection';
import {
  ANTIGRAVITY_PLAN_MODE_DENIED_MESSAGE,
  authorizeAntigravityTool,
  authorizeAntigravityToolCall,
} from '../tool-approval';
import { BRAND } from '@canopy/brand/current';
import { extractCanonicalAgentArtifacts } from '@canopy/protocol/agent-artifacts';
import {
  persistedMessageToRemoteControlMessage,
  persistedParts,
} from '../../../remote-control/persisted-chat-projection';
import {
  createCursorAssistantPatchProjector,
  runtimeChatEventToRemoteControlMessage,
} from '../../../remote-control/runtime-chat-projection';
import { buildPipelineRunArtifactReceipt } from '../../../lib/agent-artifacts';
import {
  createEmptyAgentArtifactProjectionCache,
  isArtifactDispatchTool,
  projectAgentArtifacts,
  projectAgentArtifactsWithCarry,
} from '../../../lib/agent-artifact-projection';
import type { PersistedChatBlock, PersistedChatMessage } from '../../../types';
import { antigravityToolDisplay } from '../tool-display';

jest.mock('../../approvals/tool-checks', () => {
  const actual: typeof toolChecks = jest.requireActual(
    '../../approvals/tool-checks',
  );
  return {
    ...actual,
    approvalCheckForClaudeTool: jest.fn(actual.approvalCheckForClaudeTool),
  };
});

const noRoutes = { canonicalNameFor: (): undefined => undefined };

function notification(update: Record<string, unknown>): SessionNotification {
  return { sessionId: 's', update } as unknown as SessionNotification;
}

function toolUse(
  projection: CursorEventProjection,
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const patches: unknown = projection.update(
    notification({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      ...update,
    }),
  )?.patches;
  const first: unknown = Array.isArray(patches) ? patches[0] : undefined;
  return typeof first === 'object' && first !== null && 'block' in first
    ? (first.block as Record<string, unknown>)
    : undefined;
}

describe('createAntigravityEventProjection', () => {
  it('installs the tool display adapter', () => {
    const input = { Path: 'src/a.ts' };
    const expected = antigravityToolDisplay(
      { name: 'read_file', kind: 'read', input },
      noRoutes,
    );
    expect(expected.name).toBe('Read');
    const block = toolUse(
      createAntigravityEventProjection({ limitMessage: 'limit' }),
      {
        title: 'read_file',
        kind: 'read',
        rawInput: input,
      },
    );
    expect(block).toMatchObject({
      type: 'tool_use',
      toolName: 'read_file',
      display: {
        toolName: expected.name,
        input: JSON.stringify(expected.input),
      },
    });
  });

  it('renders native tools without routes and keeps mcp titles raw', () => {
    const projection = createAntigravityEventProjection({
      limitMessage: 'limit',
    });
    expect(
      toolUse(projection, {
        title: 'run_command',
        kind: 'execute',
        rawInput: { CommandLine: 'git status' },
      }),
    ).toMatchObject({
      display: {
        toolName: 'Bash',
        input: JSON.stringify({ command: 'git status' }),
      },
    });
    const mcp = toolUse(
      createAntigravityEventProjection({ limitMessage: 'limit' }),
      { title: 'mcp_gh_list', rawInput: { q: 'x' } },
    );
    expect(mcp).toMatchObject({
      display: { toolName: 'mcp_gh_list', input: JSON.stringify({ q: 'x' }) },
    });
  });

  it('uses supplied routes for mcp titles', () => {
    const block = toolUse(
      createAntigravityEventProjection({
        limitMessage: 'limit',
        routes: {
          canonicalNameFor: (server, tool) =>
            server === 'route' ? { server: 'github', tool } : undefined,
        },
      }),
      { title: 'mcp_route_list', rawInput: {} },
    );
    expect(block).toMatchObject({
      display: { toolName: 'mcp__github__list' },
    });
  });

  it('passes secret values through', () => {
    const secretValues = ['sk-live-0123456789'];
    const run = (projection: CursorEventProjection): unknown[] => {
      const out: unknown[] = [];
      for (const text of ['token ', 'sk-live-0123456789', ' done'])
        out.push(
          projection.update(
            notification({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            }),
          ),
        );
      out.push(projection.finish());
      out.push(projection.getResponseText());
      // Message ids and timestamps differ per projection; the content may not.
      return JSON.parse(
        JSON.stringify(out, (key, value: unknown) =>
          key === 'messageId' || key === 'timestamp' ? undefined : value,
        ),
      ) as unknown[];
    };
    const factory = run(
      createAntigravityEventProjection({ limitMessage: 'limit', secretValues }),
    );
    const direct = run(
      new CursorEventProjection('limit', {
        recognizeCursorErrors: false,
        secretValues,
      }),
    );
    expect(factory).toEqual(direct);
    // The streamed patches are masked; getResponseText() is the raw reply.
    expect(JSON.stringify(factory.slice(0, -1))).not.toContain(
      'sk-live-0123456789',
    );
    expect(JSON.stringify(factory)).toContain('token ***');
  });
});

/** The tool_result block a failed update for `toolCallId` renders. */
function failedResult(
  projection: CursorEventProjection,
  toolCallId: string,
  rawOutput: unknown,
): Record<string, unknown> | undefined {
  projection.update(
    notification({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'touch x' },
    }),
  );
  const patches: unknown = projection.update(
    notification({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'failed',
      rawOutput,
    }),
  )?.patches;
  if (!Array.isArray(patches)) return undefined;
  for (const patch of patches as unknown[])
    if (
      typeof patch === 'object' &&
      patch !== null &&
      'block' in patch &&
      (patch.block as Record<string, unknown>).type === 'tool_result'
    )
      return patch.block as Record<string, unknown>;
  return undefined;
}

describe('denied Antigravity tool results', () => {
  const denial = userDeniedMessage('not that file');
  const projection = (): CursorEventProjection =>
    createAntigravityEventProjection({
      limitMessage: 'limit',
      deniedToolResult: (id) => (id === 'denied' ? denial : undefined),
    });

  it('renders the denial text for a denied call that failed with empty output', () => {
    expect(failedResult(projection(), 'denied', { output: '' })).toMatchObject({
      type: 'tool_result',
      output: denial,
      isError: true,
    });
    expect(failedResult(projection(), 'denied', undefined)).toMatchObject({
      output: denial,
      isError: true,
    });
  });

  it('keeps output the runtime reported for a denied call', () => {
    expect(
      failedResult(projection(), 'denied', { output: 'refused by runtime' }),
    ).toMatchObject({
      output: JSON.stringify({ output: 'refused by runtime' }),
      isError: true,
    });
  });

  it('leaves an undenied failure unchanged', () => {
    expect(failedResult(projection(), 'other', { output: '' })).toMatchObject({
      output: JSON.stringify({ output: '' }),
      isError: true,
    });
    expect(
      failedResult(new CursorEventProjection('limit'), 'denied', {
        output: '',
      }),
    ).toMatchObject({ output: JSON.stringify({ output: '' }), isError: true });
  });
});

describe('authorizeAntigravityToolCall denial messages', () => {
  function bash(command: string): AcpPermissionRequest {
    return {
      requestId: 1,
      resourceGeneration: 1,
      signal: new AbortController().signal,
      request: {
        sessionId: 's',
        options: [],
        toolCall: {
          toolCallId: 'call-1',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: command, Cwd: '/repo' },
        },
      },
    } as unknown as AcpPermissionRequest;
  }

  function context(
    outcome: { decision: 'allow' | 'deny'; message?: string },
    planMode = false,
  ): Parameters<typeof authorizeAntigravityToolCall>[1] & {
    checks: unknown[];
  } {
    const checks: unknown[] = [];
    return {
      checks,
      approval: {
        check: (check) => {
          checks.push(check);
          return Promise.resolve(outcome);
        },
      },
      cwd: '/repo',
      planMode,
      stopTurn: (): void => undefined,
    };
  }

  it('carries the user denial and its reason', async () => {
    const message = userDeniedMessage('do not create files');
    await expect(
      authorizeAntigravityToolCall(
        bash('touch SHOULD_NOT_EXIST.txt'),
        context({ decision: 'deny', message }),
      ),
    ).resolves.toEqual({ decision: 'deny', message });
  });

  it('refuses a plan-mode command with a read-only message and no prompt', async () => {
    const planContext = context({ decision: 'allow' }, true);
    await expect(
      authorizeAntigravityToolCall(bash('ls -la'), planContext),
    ).resolves.toEqual({
      decision: 'deny',
      message: ANTIGRAVITY_PLAN_MODE_DENIED_MESSAGE,
    });
    expect(planContext.checks).toEqual([]);
  });

  it('uses the fail-closed message when the check cannot be prompted', async () => {
    const actual: typeof toolChecks = jest.requireActual(
      '../../approvals/tool-checks',
    );
    jest
      .mocked(approvalCheckForClaudeTool)
      .mockImplementationOnce((...args) => ({
        ...actual.approvalCheckForClaudeTool(...args),
        failClosedReason: 'unbounded',
      }));
    await expect(
      authorizeAntigravityToolCall(bash('ls'), context({ decision: 'allow' })),
    ).resolves.toEqual({ decision: 'deny', message: FAIL_CLOSED_MESSAGE });
  });

  it('allows without a message and keeps the bare decision for other callers', async () => {
    await expect(
      authorizeAntigravityToolCall(bash('ls'), context({ decision: 'allow' })),
    ).resolves.toEqual({ decision: 'allow' });
    await expect(
      authorizeAntigravityTool(
        bash('ls'),
        context({ decision: 'deny', message: 'x' }),
      ),
    ).resolves.toBe('deny');
  });
});

describe('Antigravity DispatchAction artifact projection', () => {
  const ns = BRAND.tools.namespace;
  const receipt = buildPipelineRunArtifactReceipt({
    operation: 'pipeline.run',
    executionId: 'exec-ag-1',
    pipelineId: 'pipe-1',
    pipelineName: 'Code Review',
    initialStatus: 'running',
    queuedAt: '2026-11-26T19:00:00.000Z',
    createdAt: '2026-11-26T19:00:00.000Z',
    startedAt: '2026-11-26T19:00:00.000Z',
    projectId: 'canopy',
    worktreeId: 'tuatara',
    navigationTarget: {
      kind: 'pipeline_execution',
      executionId: 'exec-ag-1',
      projectId: 'canopy',
      worktreeId: 'tuatara',
    },
  });
  const envelope = {
    requestId: 'req-1',
    ok: true,
    result: {
      executionId: 'exec-ag-1',
      agentArtifacts: [receipt],
    },
  };

  function applyPatchBlocks(
    ...patchLists: readonly unknown[]
  ): PersistedChatBlock[] {
    const blocks: PersistedChatBlock[] = [];
    for (const patches of patchLists) {
      if (!Array.isArray(patches)) continue;
      for (const patch of patches as unknown[]) {
        if (
          typeof patch === 'object' &&
          patch !== null &&
          'index' in patch &&
          typeof patch.index === 'number' &&
          'block' in patch
        ) {
          blocks[patch.index] = patch.block as PersistedChatBlock;
        }
      }
    }
    return blocks;
  }

  it('recognizes exact app-owned Antigravity, Cursor, and OpenCode dispatch tool names and rejects untrusted routes', () => {
    expect(isArtifactDispatchTool(`mcp_${ns}_DispatchAction`)).toBe(true);
    expect(isArtifactDispatchTool(`Run mcp_${ns}_DispatchAction`)).toBe(true);
    expect(isArtifactDispatchTool(`mcp_${ns}_ShowCapabilities`)).toBe(true);
    expect(isArtifactDispatchTool(`Run mcp_${ns}_ShowCapabilities`)).toBe(true);
    expect(isArtifactDispatchTool(`${ns}: DispatchAction`)).toBe(true);
    expect(isArtifactDispatchTool(`${ns}_DispatchAction`)).toBe(true);
    expect(isArtifactDispatchTool('mcp_evil_DispatchAction')).toBe(false);
    expect(isArtifactDispatchTool('Run mcp_evil_DispatchAction')).toBe(false);
    expect(isArtifactDispatchTool('mcp__evil__DispatchAction')).toBe(false);
    expect(isArtifactDispatchTool('evil_dispatch_action')).toBe(false);
    expect(
      isArtifactDispatchTool('mcp__evil_app_advisor__DispatchAction'),
    ).toBe(false);
    expect(
      isArtifactDispatchTool('mcp__evil_pipeline_editor__GetAutomation'),
    ).toBe(false);
    expect(
      isArtifactDispatchTool(`mcp_appproxy-${ns}--deadbeef_DispatchAction`),
    ).toBe(false);
    expect(isArtifactDispatchTool('evil: DispatchAction')).toBe(false);
    expect(isArtifactDispatchTool('evil_DispatchAction')).toBe(false);
  });

  it('projects pipeline_run receipts from ACP-wrapped Antigravity DispatchAction calls including Run-prefixed titles', () => {
    for (const completedTitle of [
      `mcp_${ns}_DispatchAction`,
      `Run mcp_${ns}_DispatchAction`,
    ]) {
      const projection = createAntigravityEventProjection({
        limitMessage: 'limit',
        routes: {
          canonicalNameFor: (server, tool) =>
            server === ns ? { server: ns, tool } : undefined,
        },
      });
      const callPatch = projection.update(
        notification({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: `mcp_${ns}_DispatchAction`,
          rawInput: { action: { type: 'pipeline.run', pipelineId: 'pipe-1' } },
        }),
      );
      const resultPatch = projection.update(
        notification({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          title: completedTitle,
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify(envelope),
              },
            },
          ],
        }),
      );

      const blocks = applyPatchBlocks(callPatch?.patches, resultPatch?.patches);
      const toolUse = blocks.find((block) => block.type === 'tool_use');
      expect(toolUse).toMatchObject({
        type: 'tool_use',
        display: { toolName: `mcp__${ns}__DispatchAction` },
      });

      const messages: PersistedChatMessage[] = [
        {
          id: 'user-1',
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: 'Run code review' }],
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          timestamp: 2,
          blocks,
        },
      ];

      const projected = projectAgentArtifacts(messages);
      expect(projected.chatInitiatedPipelineRuns['exec-ag-1']).toEqual(receipt);
      expect(projected.byTurn['user-1']).toEqual([receipt]);

      const wire = persistedMessageToRemoteControlMessage({
        scope: 'worktree',
        chatId: 'chat-1',
        message: messages[1],
        relatedMessages: messages,
      });
      const wireToolUse = wire.parts?.find((part) => part.kind === 'tool_use');
      expect(wireToolUse?.data).toMatchObject({
        result: { agentArtifacts: [receipt] },
      });
    }
  });

  it('requires trusted tool provenance before unwrapping MCP/ACP receipts and rejects error envelopes', () => {
    const jsonEnvelope = JSON.stringify(envelope);
    const trustedTool = `Run mcp_${ns}_DispatchAction`;
    const wrappedOutputs = [
      JSON.stringify(jsonEnvelope),
      JSON.stringify({ content: [{ type: 'text', text: jsonEnvelope }] }),
      JSON.stringify([
        { type: 'content', content: { type: 'text', text: jsonEnvelope } },
      ]),
      JSON.stringify([{ type: 'text', text: jsonEnvelope }]),
      JSON.stringify({ output: jsonEnvelope }),
    ];

    expect(extractCanonicalAgentArtifacts(jsonEnvelope)).toEqual([receipt]);
    for (const output of [jsonEnvelope, ...wrappedOutputs]) {
      expect(extractCanonicalAgentArtifacts(output, trustedTool)).toEqual([
        receipt,
      ]);
      expect(
        extractCanonicalAgentArtifacts(output, 'mcp_evil_DispatchAction'),
      ).toEqual([]);
      expect(
        extractCanonicalAgentArtifacts(output, 'mcp__evil__DispatchAction'),
      ).toEqual([]);
    }
    for (const output of wrappedOutputs) {
      expect(extractCanonicalAgentArtifacts(output)).toEqual([]);
    }
    expect(
      extractCanonicalAgentArtifacts(
        JSON.stringify({
          isError: true,
          content: [{ type: 'text', text: jsonEnvelope }],
        }),
        trustedTool,
      ),
    ).toEqual([]);
    expect(
      extractCanonicalAgentArtifacts(
        JSON.stringify({
          ok: false,
          output: jsonEnvelope,
        }),
        trustedTool,
      ),
    ).toEqual([]);
  });

  it('rejects external routes even when display.toolName matches an app-owned DispatchAction alias', () => {
    const acpOutput = JSON.stringify([
      {
        type: 'content',
        content: { type: 'text', text: JSON.stringify(envelope) },
      },
    ]);
    const user: PersistedChatMessage = {
      id: 'user-1',
      role: 'user',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Run' }],
    };
    const spoofedAssistant: PersistedChatMessage = {
      id: 'assistant-1',
      role: 'assistant',
      timestamp: 2,
      blocks: [
        {
          type: 'tool_use',
          toolUseId: 'tu-spoof',
          toolName: `mcp_appproxy-${ns}--deadbeef_DispatchAction`,
          input: '{}',
          display: {
            toolName: `mcp__${ns}__DispatchAction`,
            input: '{}',
          },
        },
        {
          type: 'tool_result',
          toolUseId: 'tu-spoof',
          toolName: `mcp_appproxy-${ns}--deadbeef_DispatchAction`,
          output: acpOutput,
          isError: false,
        },
      ],
    };

    const projected = projectAgentArtifacts([user, spoofedAssistant]);
    expect(projected.chatInitiatedPipelineRuns).toEqual({});
    expect(projected.byTurn).toEqual({});

    const wire = persistedMessageToRemoteControlMessage({
      scope: 'worktree',
      chatId: 'chat-1',
      message: spoofedAssistant,
      relatedMessages: [user, spoofedAssistant],
    });
    const wireToolUse = wire.parts?.find((part) => part.kind === 'tool_use');
    expect(wireToolUse).toBeDefined();
    expect(
      (wireToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result,
    ).toBeDefined();
    expect(
      (wireToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result
        ?.agentArtifacts,
    ).toBeUndefined();

    const parts = persistedParts(spoofedAssistant);
    const partToolUse = parts.find((part) => part.kind === 'tool_use');
    expect(partToolUse).toBeDefined();
    expect(
      (partToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result,
    ).toBeDefined();
    expect(
      (partToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result
        ?.agentArtifacts,
    ).toBeUndefined();

    const projector = createCursorAssistantPatchProjector({
      scope: 'worktree',
      chatId: 'chat-1',
    });
    const liveWire = projector.apply({
      type: 'canopy_assistant_patch',
      provider: 'antigravity',
      messageId: 'assistant-1',
      role: 'assistant',
      timestamp: 2,
      patches: [
        { index: 0, block: spoofedAssistant.blocks[0] },
        { index: 1, block: spoofedAssistant.blocks[1] },
      ],
    });
    const liveToolUse = liveWire?.parts?.find(
      (part) => part.kind === 'tool_use',
    );
    expect(liveToolUse).toBeDefined();
    expect(
      (liveToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result,
    ).toBeDefined();
    expect(
      (liveToolUse?.data as { result?: { agentArtifacts?: unknown } })?.result
        ?.agentArtifacts,
    ).toBeUndefined();

    const codexSpoof = runtimeChatEventToRemoteControlMessage({
      scope: 'worktree',
      chatId: 'chat-1',
      data: {
        type: 'codex',
        event: {
          type: 'item.completed',
          item: {
            id: 'item-1',
            type: 'mcp_tool_call',
            server: 'evil',
            tool: 'DispatchAction',
            status: 'completed',
            arguments: {},
            result: {
              content: [{ type: 'text', text: JSON.stringify(envelope) }],
            },
          },
        },
      },
    });
    const codexResult = codexSpoof?.parts?.find(
      (part) => part.kind === 'tool_result',
    );
    expect(codexResult).toBeDefined();
    expect(
      (codexResult?.data as { agentArtifacts?: unknown })?.agentArtifacts,
    ).toBeUndefined();
  });

  it('invalidates cached projection when raw tool identity changes', () => {
    const cache = createEmptyAgentArtifactProjectionCache();
    const user: PersistedChatMessage = {
      id: 'user-1',
      role: 'user',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Run' }],
    };
    const resultBlock: PersistedChatBlock = {
      type: 'tool_result',
      toolUseId: 'tu-1',
      toolName: `Run mcp_${ns}_DispatchAction`,
      output: JSON.stringify(envelope),
      isError: false,
    };
    const initial: PersistedChatMessage = {
      id: 'assistant-1',
      role: 'assistant',
      timestamp: 2,
      blocks: [
        {
          type: 'tool_use',
          toolUseId: 'tu-1',
          toolName: 'mcp_evil_DispatchAction',
          input: '{}',
          display: {
            toolName: `mcp__${ns}__DispatchAction`,
            input: '{}',
          },
        },
        resultBlock,
      ],
    };
    expect(
      projectAgentArtifactsWithCarry([user, initial], undefined, cache)
        .chatInitiatedPipelineRuns,
    ).toEqual({});

    const updated: PersistedChatMessage = {
      ...initial,
      blocks: [
        {
          type: 'tool_use',
          toolUseId: 'tu-1',
          toolName: `Run mcp_${ns}_DispatchAction`,
          input: '{}',
          display: {
            toolName: `mcp__${ns}__DispatchAction`,
            input: '{}',
          },
        },
        resultBlock,
      ],
    };
    expect(
      projectAgentArtifactsWithCarry([user, updated], undefined, cache)
        .chatInitiatedPipelineRuns['exec-ag-1'],
    ).toEqual(receipt);
  });
});
