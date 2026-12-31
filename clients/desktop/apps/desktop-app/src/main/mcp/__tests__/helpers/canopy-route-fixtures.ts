import {
  CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS,
  type CanopyInjectedToolSurface,
} from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type { LedgerToolsRuntime } from '../../../canopy-tools/ledger-tools-runtime';
import type { CanopyWorktreeSessionRoute } from '../../http-proxy-service';

type RouteFields = Omit<
  CanopyWorktreeSessionRoute,
  | 'sessionKey'
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'chatTurn'
  | 'sdkSessionId'
  | 'authToken'
  | 'createdAt'
  | 'hookHandler'
>;

const ledgerTools = (): LedgerToolsRuntime =>
  ({}) as unknown as LedgerToolsRuntime;

function fixture(
  name: string,
  fields: RouteFields,
): CanopyWorktreeSessionRoute {
  return {
    sessionKey: `k-${name}`,
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    chatTurn: false,
    sdkSessionId: 's',
    authToken: `t-${name}`,
    createdAt: 0,
    hookHandler: () => undefined,
    interfaceTools: [
      'ui.get_current_ui_state',
      'ui.pipeline_editor.adopt_saved',
      'ui.pipeline_editor.create',
      'ui.pipeline_editor.get_current',
      'ui.pipeline_editor.list',
      'ui.pipeline_editor.open',
      'ui.pipeline_editor.prepare_save',
      'ui.pipeline_editor.set_yaml',
      'ui.pipeline_editor.to_list',
      'ui.show_files',
    ],
    ...fields,
  };
}

export function canopyRouteFixtures(): CanopyWorktreeSessionRoute[] {
  const surfaces = Object.keys(
    CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS,
  ).sort() as CanopyInjectedToolSurface[];
  const delegate = (exclusive: boolean): RouteFields =>
    ({
      toolSurface: 'native-sdk',
      managedDelegation: {
        exclusive,
        tools: [
          {
            name: 'delegate_task',
            description: 'Delegate.',
            inputSchema: { type: 'object' },
          },
        ],
        invoke: () => Promise.resolve({ text: '' }),
      },
    }) as unknown as RouteFields;
  return [
    ...surfaces.flatMap((toolSurface) => [
      fixture(`${toolSurface}-full`, {
        toolSurface,
        providerType: toolSurface.startsWith('antigravity-')
          ? 'antigravity'
          : 'claude',
        ledgerTools: ledgerTools(),
        codeGraphToolsAdvertised: true,
      }),
      fixture(`${toolSurface}-bare`, {
        toolSurface,
        providerType: toolSurface.startsWith('antigravity-')
          ? 'antigravity'
          : 'claude',
        codeGraphToolsAdvertised: false,
      }),
    ]),
    fixture('cursor-no-deferred', {
      toolSurface: 'cursor-acp',
      providerType: 'cursor',
      deferredToolsAllowed: false,
    }),
    fixture('opencode-no-deferred', {
      toolSurface: 'opencode-acp',
      providerType: 'opencode',
      deferredToolsAllowed: false,
    }),
    fixture('antigravity-no-deferred', {
      toolSurface: 'antigravity-acp',
      providerType: 'antigravity',
      deferredToolsAllowed: false,
    }),
    fixture('advisor-claude', {
      assistantMode: 'app-advisor',
      providerType: 'claude',
      ledgerTools: ledgerTools(),
      appAdvisorRuntime: {
        startForkedAgent: () => Promise.resolve(),
      } as unknown as RouteFields['appAdvisorRuntime'],
    }),
    fixture('advisor-cursor', {
      assistantMode: 'app-advisor',
      providerType: 'cursor',
    }),
    fixture('pipeline-editor', {
      assistantMode: 'pipeline-editor',
      providerType: 'claude',
    }),
    fixture('delegate-exclusive', delegate(true)),
    fixture('delegate-shared', delegate(false)),
    fixture('worker-none', {
      toolSurface: 'claude-worker',
      workerMemoryToolExposure: 'none',
    }),
    fixture('worker-ro-ledger', {
      toolSurface: 'claude-worker',
      workerMemoryToolExposure: 'read-only',
      ledgerTools: ledgerTools(),
    }),
    fixture('worker-rw-ledger', {
      toolSurface: 'claude-worker',
      workerMemoryToolExposure: 'read-write',
      ledgerTools: ledgerTools(),
      reportStructuredResultSchema: { type: 'object' },
    }),
    fixture('worker-rw-pipeline-agent', {
      toolSurface: 'claude-worker',
      workerMemoryToolExposure: 'read-write',
      ledgerTools: ledgerTools(),
      pipelineAgentActions: { executionId: 'e', reviewSecretValues: () => [] },
    }),
    fixture('worker-ro-pipeline-agent', {
      toolSurface: 'claude-worker',
      workerMemoryToolExposure: 'read-only',
    }),
    fixture('ledger-subprocess-pipeline-agent', {
      toolSurface: 'claude-worker',
      ledgerTools: ledgerTools(),
      pipelineAgentActions: { executionId: 'e', reviewSecretValues: () => [] },
      authorizeToolCall: () => Promise.resolve(true),
    }),
  ];
}
