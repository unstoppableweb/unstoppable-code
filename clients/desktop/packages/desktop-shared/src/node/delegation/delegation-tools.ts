import { randomUUID } from 'node:crypto';
import type {
  createSdkMcpServer,
  McpSdkServerConfigWithInstance,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import type { DynamicToolCallResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolSpec';
import type { CodexHostToolPolicy } from '@canopy/execution-engine/node/codex-runtime/thread-handle';
import { isJsonValue } from '@canopy/execution-engine/node/codex-runtime';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type { CanopyToolLocalCalls } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  ADD_LEDGER_ENTRY_DESCRIPTION,
  SEARCH_LEDGER_ENTRIES_DESCRIPTION,
  UPDATE_LEDGER_ENTRY_DESCRIPTION,
  addLedgerEntryJsonSchema,
  searchLedgerEntriesJsonSchema,
  updateLedgerEntryJsonSchema,
} from '@canopy/execution-engine/node/ledger-tools/definitions';
import type {
  LedgerToolInvocation,
  LedgerToolKey,
  LedgerToolsRuntime,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import { z } from 'zod/v4';
import { prepareChildToolSchema } from './child-tool-schema';
import type { DelegationParent } from './parent';

export type DelegationCallGate = (
  tool: string,
  input: unknown,
  callId: string,
  signal: AbortSignal | undefined,
) => Promise<string | undefined>;

export interface CodexToolGroup {
  specs: DynamicToolSpec[];
  policy: CodexHostToolPolicy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonSchema(
  value: unknown,
): value is Parameters<typeof z.fromJSONSchema>[0] {
  return (
    typeof value === 'boolean' ||
    (isJsonValue(value) && value !== null && !Array.isArray(value))
  );
}

function delegatedToolSchema(inputSchema: unknown): z.ZodObject {
  const original: unknown = JSON.parse(
    JSON.stringify(inputSchema, (key, value: unknown) =>
      key === 'default' ? undefined : value,
    ),
  );
  const parsed = prepareChildToolSchema(original);
  if (!isJsonSchema(parsed))
    throw new Error('Delegated tool schema must be JSON Schema');
  const schema = z.fromJSONSchema(parsed);
  if (!(schema instanceof z.ZodObject))
    throw new Error('Delegated tool schema must be an object');
  if (isRecord(original) && isRecord(original.properties)) {
    for (const [name, property] of Object.entries(original.properties)) {
      const field: unknown = schema.shape[name];
      if (
        isRecord(property) &&
        property.type === 'string' &&
        property.format === 'date-time' &&
        property.pattern === undefined &&
        field instanceof z.ZodType
      )
        z.globalRegistry.add(field, { ...field.meta(), format: 'date-time' });
    }
  }
  return schema;
}

function claudeToolRequestSignal(extra: unknown): AbortSignal | undefined {
  if (typeof extra !== 'object' || extra === null || !('signal' in extra))
    return undefined;
  return extra.signal instanceof AbortSignal ? extra.signal : undefined;
}

function claudeToolUseId(extra: unknown): string | undefined {
  const meta = isRecord(extra) ? extra._meta : undefined;
  const toolUseId = isRecord(meta) ? meta['claudecode/toolUseId'] : undefined;
  return typeof toolUseId === 'string' && toolUseId.length > 0
    ? toolUseId
    : undefined;
}

function claudeDelegationShape(
  inputSchema: unknown,
): Parameters<typeof tool>[2] {
  return {
    ...delegatedToolSchema(inputSchema).shape,
    _hostCorrelation: z
      .string()
      .optional()
      .describe('Host-injected native tool binding. Do not supply this field.'),
  };
}

function claudeDelegationTools(
  defineTool: typeof tool,
  delegation: DelegationParent,
  refuses?: DelegationCallGate,
): ReturnType<typeof tool>[] {
  return delegation.projection.tools.map((definition) => {
    return defineTool(
      definition.name,
      definition.description,
      claudeDelegationShape(definition.inputSchema),
      async (input: Record<string, unknown>, extra: unknown) => {
        const { _hostCorrelation: token, ...asked } = input;
        void token;
        const refused = await refuses?.(
          definition.name,
          asked,
          claudeToolUseId(extra) ?? randomUUID(),
          claudeToolRequestSignal(extra),
        );
        if (refused !== undefined)
          return {
            content: [{ type: 'text' as const, text: refused }],
            isError: true,
          };
        const result = await delegation.invokeClaude(definition.name, input);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          isError: !result.ok,
        };
      },
    );
  });
}

export type DelegateToolAuthorizer = (
  tool: string,
  readOnly: boolean,
  callId: string,
  signal?: AbortSignal,
) => Promise<boolean>;

export type DelegateLedger = Pick<LedgerToolsRuntime, 'execute'>;

export interface DelegateAppTool {
  readonly name: string;
  readonly codexName: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
}

interface DelegateAppToolCall {
  readonly callId: string;
  readonly signal?: AbortSignal;
}

interface DelegateAppToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface DelegateAppTools<Tool extends DelegateAppTool> {
  readonly tools: readonly Tool[];
  toolForClaudeName(name: string): Tool | undefined;
  toolForCodexName(name: string): Tool | undefined;
  authorize(tool: Tool, call: DelegateAppToolCall): Promise<boolean>;
  run(
    tool: Tool,
    input: unknown,
    call: DelegateAppToolCall,
  ): Promise<DelegateAppToolResult>;
  execute(
    tool: Tool,
    input: unknown,
    call: DelegateAppToolCall,
  ): Promise<DelegateAppToolResult>;
}

export const CHILD_LEDGER_TOOLS: readonly {
  readonly key: LedgerToolKey;
  readonly description: string;
  readonly inputSchema: JsonValue;
  readonly readOnly: boolean;
}[] = [
  {
    key: 'add_ledger_entry',
    description: ADD_LEDGER_ENTRY_DESCRIPTION,
    inputSchema: addLedgerEntryJsonSchema,
    readOnly: false,
  },
  {
    key: 'search_ledger_entries',
    description: SEARCH_LEDGER_ENTRIES_DESCRIPTION,
    inputSchema: searchLedgerEntriesJsonSchema,
    readOnly: true,
  },
  {
    key: 'update_ledger_entry',
    description: UPDATE_LEDGER_ENTRY_DESCRIPTION,
    inputSchema: updateLedgerEntryJsonSchema,
    readOnly: false,
  },
];

function authorizeChildLedgerCall(
  authorize: DelegateToolAuthorizer | undefined,
  definition: (typeof CHILD_LEDGER_TOOLS)[number],
  callId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (authorize === undefined || signal?.aborted === true) {
    return Promise.resolve(false);
  }
  return authorize(
    CANOPY_INJECTED_TOOL_REGISTRY[definition.key].displayName,
    definition.readOnly,
    callId,
    signal,
  );
}

function claudeLedgerInvocation(extra: unknown): LedgerToolInvocation {
  const toolUseId = claudeToolUseId(extra);
  const signal = claudeToolRequestSignal(extra);
  return {
    ...(toolUseId === undefined ? {} : { invocationId: `claude:${toolUseId}` }),
    ...(signal === undefined ? {} : { signal }),
  };
}

const ledgerToolName = (key: LedgerToolKey): string =>
  CANOPY_INJECTED_TOOL_REGISTRY[key].displayName;

function claudeLedgerTools(
  defineTool: typeof tool,
  ledger: DelegateLedger,
  authorize: DelegateToolAuthorizer | undefined,
): ReturnType<typeof tool>[] {
  return CHILD_LEDGER_TOOLS.map((definition) => {
    const shape: Parameters<typeof tool>[2] = delegatedToolSchema(
      definition.inputSchema,
    ).shape;
    return defineTool(
      ledgerToolName(definition.key),
      definition.description,
      shape,
      async (input: Record<string, unknown>, extra: unknown) => {
        const invocation = claudeLedgerInvocation(extra);
        const allowed = await authorizeChildLedgerCall(
          authorize,
          definition,
          claudeToolUseId(extra) ?? randomUUID(),
          invocation.signal,
        );
        if (!allowed)
          return {
            content: [
              {
                type: 'text' as const,
                text: `${ledgerToolName(definition.key)} was denied by the delegated task's approval policy.`,
              },
            ],
            isError: true,
          };
        const result = await ledger.execute(definition.key, input, invocation);
        return {
          content: [{ type: 'text' as const, text: result.text }],
          isError: result.isError === true,
        };
      },
    );
  });
}

function claudeAppTools<Tool extends DelegateAppTool>(
  defineTool: typeof tool,
  appTools: DelegateAppTools<Tool>,
): ReturnType<typeof tool>[] {
  return appTools.tools.map((appTool) => {
    const shape: Parameters<typeof tool>[2] = delegatedToolSchema(
      appTool.inputSchema,
    ).shape;
    return defineTool(
      appTool.name,
      appTool.description,
      shape,
      async (input: Record<string, unknown>, extra: unknown) => {
        const signal = claudeToolRequestSignal(extra);
        const result = await appTools.execute(appTool, input, {
          callId: randomUUID(),
          ...(signal && { signal }),
        });
        return {
          content: [{ type: 'text' as const, text: result.text }],
          isError: result.isError === true,
        };
      },
    );
  });
}

export interface ClaudeDelegateTools {
  owns(name: string): boolean;
  bind(
    name: string,
    input: unknown,
    callId: string,
  ): ReturnType<DelegationParent['bindClaude']>;
  ownsAppTool(name: string): boolean;
  readonly server: McpSdkServerConfigWithInstance;
}

interface DelegateToolSources<Tool extends DelegateAppTool> {
  readonly delegation?: DelegationParent;
  readonly refuses?: DelegationCallGate;
  readonly appTools?: DelegateAppTools<Tool>;
  readonly ledger?: DelegateLedger;
  readonly authorizeLedger?: DelegateToolAuthorizer;
}

export function createClaudeDelegateTools<Tool extends DelegateAppTool>(
  options: DelegateToolSources<Tool> & {
    readonly namespace: string;
    readonly sdk: {
      readonly createSdkMcpServer: typeof createSdkMcpServer;
      readonly tool: typeof tool;
    };
  },
): ClaudeDelegateTools | undefined {
  const { namespace, sdk, delegation, appTools, ledger } = options;
  if (!delegation && !appTools?.tools.length && !ledger) return undefined;
  const prefix = `mcp__${namespace}__`;
  const bare = (name: string): string =>
    name.startsWith(prefix) ? name.slice(prefix.length) : '';
  const ownsLedgerTool = (name: string): boolean =>
    ledger !== undefined &&
    CHILD_LEDGER_TOOLS.some(({ key }) => ledgerToolName(key) === bare(name));
  return {
    owns: (name) => delegation?.ownsTool(bare(name)) === true,
    bind: (name, input, callId) =>
      delegation
        ? delegation.bindClaude(bare(name), input, callId)
        : {
            ok: false,
            error: {
              code: 'capability_unavailable',
              message: 'Managed delegation tools are unavailable.',
              retryable: false,
            },
          },
    ownsAppTool: (name) =>
      ownsLedgerTool(name) || appTools?.toolForClaudeName(name) !== undefined,
    server: sdk.createSdkMcpServer({
      name: namespace,
      version: '1.0.0',
      tools: [
        ...(delegation
          ? claudeDelegationTools(sdk.tool, delegation, options.refuses)
          : []),
        ...(appTools ? claudeAppTools(sdk.tool, appTools) : []),
        ...(ledger
          ? claudeLedgerTools(sdk.tool, ledger, options.authorizeLedger)
          : []),
      ],
    }),
  };
}

function createCodexDelegationTools(
  parent: DelegationParent,
  threadId: string,
  refuses?: DelegationCallGate,
): CodexToolGroup {
  const specs: DynamicToolSpec[] = parent.projection.tools.map((definition) => {
    if (!isJsonValue(definition.inputSchema))
      throw new Error('Invalid delegation tool schema');
    return {
      type: 'function',
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      deferLoading: false,
    };
  });
  return {
    specs,
    policy: {
      allowedTools: parent.projection.tools.map(({ name }) => ({
        namespace: null,
        tool: name,
      })),
      authorize: (call, signal): Promise<boolean> =>
        Promise.resolve(
          !signal.aborted &&
            parent.active &&
            call.threadId === threadId &&
            call.namespace === null &&
            parent.ownsTool(call.tool),
        ),
      execute: async (call, signal): Promise<DynamicToolCallResponse> => {
        if (signal.aborted || call.namespace !== null)
          return { success: false, contentItems: [] };
        const refused = await refuses?.(
          call.tool,
          call.arguments,
          call.callId,
          signal,
        );
        if (refused !== undefined)
          return {
            success: false,
            contentItems: [{ type: 'inputText', text: refused }],
          };
        const result = await parent.invokeCodex(
          call.tool,
          call.arguments,
          call,
          threadId,
          call.turnId,
        );
        return {
          success: result.ok,
          contentItems: [{ type: 'inputText', text: JSON.stringify(result) }],
        };
      },
    },
  };
}

function combineCodexToolGroups(
  groups: readonly CodexToolGroup[],
): CodexToolGroup | undefined {
  if (groups.length === 0) return undefined;
  const policyFor = (tool: string): CodexHostToolPolicy | undefined =>
    groups.find((group) =>
      group.policy.allowedTools.some((entry) => entry.tool === tool),
    )?.policy;
  return {
    specs: groups.flatMap((group) => group.specs),
    policy: {
      allowedTools: groups.flatMap((group) => group.policy.allowedTools),
      authorize: (call, signal): Promise<boolean> =>
        policyFor(call.tool)?.authorize(call, signal) ?? Promise.resolve(false),
      execute: (call, signal): Promise<DynamicToolCallResponse> =>
        policyFor(call.tool)?.execute(call, signal) ??
        Promise.resolve({ success: false, contentItems: [] }),
    },
  };
}

function createCodexLedgerTools(
  ledger: DelegateLedger,
  threadId: string,
  isActive: () => boolean,
  authorizeLedger: DelegateToolAuthorizer | undefined,
): CodexToolGroup {
  const definitions = CHILD_LEDGER_TOOLS.map((definition) => ({
    ...definition,
    name: CANOPY_INJECTED_TOOL_REGISTRY[definition.key].codexToolName,
  }));
  const definitionOf = (
    name: string,
  ): (typeof definitions)[number] | undefined =>
    definitions.find((definition) => definition.name === name);
  const keyOf = (name: string): LedgerToolKey | undefined =>
    definitionOf(name)?.key;
  return {
    specs: definitions.map((definition): DynamicToolSpec => ({
      type: 'function',
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      deferLoading: false,
    })),
    policy: {
      allowedTools: definitions.map(({ name }) => ({
        namespace: null,
        tool: name,
      })),
      authorize: (call, signal): Promise<boolean> => {
        const definition = definitionOf(call.tool);
        return !signal.aborted &&
          isActive() &&
          call.threadId === threadId &&
          call.namespace === null &&
          definition !== undefined
          ? authorizeChildLedgerCall(
              authorizeLedger,
              definition,
              call.callId,
              signal,
            )
          : Promise.resolve(false);
      },
      execute: async (call, signal): Promise<DynamicToolCallResponse> => {
        const key = keyOf(call.tool);
        if (
          signal.aborted ||
          call.namespace !== null ||
          call.threadId !== threadId ||
          key === undefined
        )
          return { success: false, contentItems: [] };
        const result = await ledger.execute(key, call.arguments, {
          invocationId: `codex:${call.threadId}:${call.turnId}:${call.callId}`,
          signal,
        });
        return {
          success: result.isError !== true,
          contentItems: [{ type: 'inputText', text: result.text }],
        };
      },
    },
  };
}

function createCodexAppTools<Tool extends DelegateAppTool>(
  appTools: DelegateAppTools<Tool>,
  threadId: string,
): CodexToolGroup {
  const owned = (call: {
    tool: string;
    namespace: string | null;
    threadId: string;
  }): Tool | undefined =>
    call.namespace === null && call.threadId === threadId
      ? appTools.toolForCodexName(call.tool)
      : undefined;
  return {
    specs: appTools.tools.map((appTool) => ({
      type: 'function',
      name: appTool.codexName,
      description: appTool.description,
      inputSchema: appTool.inputSchema,
      deferLoading: false,
    })),
    policy: {
      allowedTools: appTools.tools.map(({ codexName }) => ({
        namespace: null,
        tool: codexName,
      })),
      authorize: (call, signal): Promise<boolean> => {
        const appTool = owned(call);
        return appTool && !signal.aborted
          ? appTools.authorize(appTool, { callId: call.callId, signal })
          : Promise.resolve(false);
      },
      execute: async (call, signal): Promise<DynamicToolCallResponse> => {
        const appTool = owned(call);
        if (!appTool || signal.aborted)
          return { success: false, contentItems: [] };
        const result = await appTools.run(appTool, call.arguments, {
          callId: call.callId,
          signal,
        });
        return {
          success: result.isError !== true,
          contentItems: [{ type: 'inputText', text: result.text }],
        };
      },
    },
  };
}

export function createCodexDelegateTools<Tool extends DelegateAppTool>(
  options: DelegateToolSources<Tool> & { readonly threadId: string },
): CodexToolGroup | undefined {
  const { delegation, appTools, ledger, threadId } = options;
  return combineCodexToolGroups([
    ...(delegation
      ? [createCodexDelegationTools(delegation, threadId, options.refuses)]
      : []),
    ...(appTools?.tools.length
      ? [createCodexAppTools(appTools, threadId)]
      : []),
    ...(ledger
      ? [
          createCodexLedgerTools(
            ledger,
            threadId,
            () => delegation?.active ?? true,
            options.authorizeLedger,
          ),
        ]
      : []),
  ]);
}

export const DELEGATE_CHANGING_TOOLS: ReadonlySet<CanopyInjectedToolKey> =
  new Set<CanopyInjectedToolKey>([
    'save_memory',
    'dispatch_action',
    'build_or_update_code_graph',
    'setup_watchers',
    'watch_github_items',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
  ]);

const ofDelegate = (text: string): string =>
  text
    .replace(/\bthis chat\b/g, 'this delegated task')
    .replace(/\bthis worktree\b/g, 'the parent worktree');

export function forDelegate(value: JsonValue, key?: string): JsonValue {
  if (typeof value === 'string')
    return key === 'description' ? ofDelegate(value) : value;
  if (Array.isArray(value)) return value.map((entry) => forDelegate(entry));
  if (value === null || typeof value !== 'object') return value;
  const mapped: { [key in string]?: JsonValue } = {};
  for (const [entryKey, entry] of Object.entries(value))
    if (entry !== undefined) mapped[entryKey] = forDelegate(entry, entryKey);
  return mapped;
}

const TOOLS_ONLY_IN_THE_APP: ReadonlySet<CanopyInjectedToolKey> =
  new Set<CanopyInjectedToolKey>([
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'search_deferred_tools',
    'load_deferred_tools',
  ]);

export const isDelegateTurnTool = (key: string): boolean =>
  CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS['managed-delegate'].some(
    (known) => known === key && !TOOLS_ONLY_IN_THE_APP.has(known),
  );

export interface DelegateTurnTool extends DelegateAppTool {
  readonly key: Parameters<CanopyToolLocalCalls['call']>[0];
}

export interface DelegateTurnTools extends DelegateAppTools<DelegateTurnTool> {
  guidance(harness: 'claude' | 'codex'): string;
}

export async function delegateTurnTools(options: {
  readonly route: CanopyToolLocalCalls;
  readonly authorize: DelegateToolAuthorizer;
  readonly isolated: boolean;
}): Promise<DelegateTurnTools | undefined> {
  const { route, authorize: ask, isolated } = options;
  const tools = (await route.list()).flatMap((listed): DelegateTurnTool[] => {
    const { key, name, description, inputSchema } = listed;
    return isDelegateTurnTool(key) && isJsonValue(inputSchema)
      ? [
          {
            key,
            name,
            codexName: CANOPY_INJECTED_TOOL_REGISTRY[key].codexToolName,
            description: ofDelegate(description),
            inputSchema: forDelegate(inputSchema),
          },
        ]
      : [];
  });
  if (tools.length === 0) return undefined;
  const authorize: DelegateTurnTools['authorize'] = (tool, call) =>
    ask(
      tool.name,
      !DELEGATE_CHANGING_TOOLS.has(tool.key),
      call.callId,
      call.signal,
    );
  const run: DelegateTurnTools['run'] = (tool, input, { callId, signal }) =>
    route.call(tool.key, input, {
      toolUseId: callId,
      ...(signal && { signal }),
    });
  return {
    tools,
    toolForClaudeName: (name) =>
      tools.find(
        ({ key }) => CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName === name,
      ),
    toolForCodexName: (name) =>
      tools.find(({ codexName }) => codexName === name),
    authorize,
    run,
    execute: async (tool, input, call) =>
      (await authorize(tool, call))
        ? run(tool, input, call)
        : {
            text: `${tool.name} was denied by the delegated task's approval policy.`,
            isError: true,
          },
    guidance: (harness) =>
      [
        `App tools from the parent project are available: ${tools.map(({ name, codexName }) => (harness === 'codex' ? codexName : name)).join(', ')}.`,
        "Use them for this project's saved memory, earlier chats, script output, workflow definitions, review comments and code graph.",
        ...(isolated
          ? [
              "Script output, review comments and the code graph describe the parent's worktree, which can differ from this checkout.",
            ]
          : []),
        "Each call follows the parent's approval policy.",
      ].join(' '),
  };
}
