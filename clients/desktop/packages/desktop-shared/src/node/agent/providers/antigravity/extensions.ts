import { createHash, randomUUID } from 'node:crypto';
import { unattendedPluginOptions } from '@canopy/core-runtime/node/agent/session';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import type { McpServer } from '@agentclientprotocol/sdk/unstable';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpToolCallTranslation } from '@canopy/execution-engine/node/codex-runtime/mcp-tool-call-transform';
import { prepareAntigravityCapabilities } from '@canopy/desktop-shared/node/antigravity/capabilities';
import {
  capabilityFiles,
  capabilityInstructionIdentity,
} from '@canopy/desktop-shared/node/capabilities/file-snapshot';
import {
  effectiveCapabilityDigest,
  effectiveCapabilitySelections,
  type EffectiveCapabilityContent,
  type EffectiveCapabilityOmission,
  type EffectiveCapabilitySelections,
} from '@canopy/desktop-shared/node/capabilities/effective-snapshot';
import { mcpCapabilityIdentityKey } from '@canopy/protocol/canopy-core';
import { cursorCanopyMcpServerNames } from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import { emptyCursorCapabilityProjection } from '@canopy/desktop-shared/lib/cursor-capabilities';
import {
  getEnhancedEnv,
  getBundledBinaryMember,
  resolveBundledBinary,
} from '@canopy/execution-engine/pipelines/config-paths';
import { hasAnySelections } from '@canopy/desktop-shared/types';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import type {
  ProviderApprovalSessionHandle,
  ProviderStdioMcpBroker,
} from '@canopy/core-runtime/node/agent/providers/shared';
import { antigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import { antigravityProfileDirectory } from '@canopy/desktop-shared/node/antigravity/runtime';
import { getAntigravityConnectionGeneration } from './connection-generation';
import { AntigravityExternalToolSchemas } from './external-mcp-schemas';

const definitionSchema = z.object({
  type: z.enum(['stdio', 'http', 'sse']).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  enabled: z.boolean().optional(),
  allowedTools: z.unknown().optional(),
  disabledTools: z.unknown().optional(),
  enabled_tools: z.unknown().optional(),
  disabled_tools: z.unknown().optional(),
  default_tools_approval_mode: z.unknown().optional(),
  tools: z.unknown().optional(),
});

export interface AntigravitySelectedMcp {
  name: string;
  transport: 'http' | 'stdio';
  identity: string;
  server: McpServer;
  listedTools?: () => () => readonly Tool[] | undefined;
}

export interface AntigravityExtensionSnapshot {
  selections: EffectiveCapabilitySelections;
  content: Omit<EffectiveCapabilityContent, 'files'>;
  files(signal: AbortSignal): Promise<Record<string, string>>;
  selectedMcp: AntigravitySelectedMcp[];
  omitted: EffectiveCapabilityOmission[];
}

export interface AntigravityExtensions {
  servers: McpServer[];
  instructions: string;
  fingerprint: string;
  notices: string[];
  snapshot: AntigravityExtensionSnapshot;
  expandPrompt(text: string): string;
  close(): Promise<void>;
}

const UNLOADED_FACETS: readonly EffectiveCapabilityOmission[] = [
  {
    subject: 'native repository discovery',
    reason:
      'Not captured. Antigravity can discover repository customizations outside host selection (CAP-02).',
  },
  {
    subject: 'native built-in tools',
    reason:
      'Not captured. Native tools, including built-in subagents, are not listed here and some run without host approval in runtime 1.5.1.',
  },
  {
    subject: 'plugin hooks',
    reason: 'Antigravity does not load plugin hooks.',
  },
  {
    subject: 'plugin agents',
    reason: 'Antigravity does not load native plugin agents.',
  },
];

function mcpIdentity(
  identities:
    | readonly Parameters<typeof mcpCapabilityIdentityKey>[0][]
    | undefined,
  definition: z.infer<typeof definitionSchema>,
): string {
  if (identities && identities.length > 0)
    return identities.map(mcpCapabilityIdentityKey).sort().join('\n');
  return effectiveCapabilityDigest({
    type: definition.type ?? 'stdio',
    command: definition.command,
    args: definition.args,
    cwd: definition.cwd,
    envKeys: Object.keys(definition.env ?? {}).sort(),
  });
}

async function deliveredFiles(
  root: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  try {
    return await capabilityFiles([root], signal, 'Antigravity');
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return {};
    throw error;
  }
}

export async function openAntigravityExtensions(input: {
  sessionKey: string;
  options: AgentSessionOptions;
  approval: ProviderApprovalSessionHandle;
  signal: AbortSignal;
  planMode: boolean;
  stopTurn: () => void;
  ownsSessionResources: () => boolean;
  toolCallAllowed?: () => boolean;
  includeMcp?: boolean;
  skipUnsupportedMcp?: boolean;
}): Promise<AntigravityExtensions> {
  const { options } = input;
  const ownerId = `antigravity-extensions:${randomUUID()}`;
  const capabilityRoot = join(
    antigravityProfileDirectory(),
    'selected-capabilities',
    createHash('sha256').update(input.sessionKey).digest('hex'),
    randomUUID(),
  );
  const lifetime = new AbortController();
  const signal = AbortSignal.any([input.signal, lifetime.signal]);
  const host = antigravityHostPort();
  const proxy = host.mcp.getMcpHttpProxyService();
  let broker: ProviderStdioMcpBroker | undefined;
  let closed = false;
  const available = (): boolean =>
    !closed && !signal.aborted && input.ownsSessionResources();
  const permitted = (): boolean => input.toolCallAllowed?.() !== false;
  const schemas = new AntigravityExternalToolSchemas(
    host.mcp.createMcpToolArgumentClassifier(),
  );
  const gate = async (
    server: string,
    tool: string,
    args: unknown,
    callSignal: AbortSignal = signal,
  ): Promise<boolean | { refusal: string }> => {
    if (!available() || callSignal.aborted || !permitted()) return false;
    const callAbort =
      callSignal === signal ? signal : AbortSignal.any([signal, callSignal]);
    if (
      !(await host.connection.isAntigravityConnectionEnabled()) ||
      !available()
    )
      return false;
    const checked = await schemas.check(server, tool, args, callAbort);
    if (!checked.ok) return { refusal: checked.refusal };
    if (!available() || callSignal.aborted) return false;
    const outcome = await host.mcp.authorizeCursorMcpTool(
      { server, tool, args },
      {
        approval: input.approval,
        cwd: options.cwd,
        toolCallId: randomUUID(),
        planMode: input.planMode,
        providerLabel: 'Antigravity',
        signal: callAbort,
      },
    );
    if (outcome.stopTurn) input.stopTurn();
    if (
      !available() ||
      callSignal.aborted ||
      outcome.stopTurn ||
      outcome.decision !== 'allow' ||
      !permitted()
    )
      return false;
    const decided = await schemas.confirm(checked.entry, args, callAbort);
    if (!decided.ok) return { refusal: decided.refusal };
    if (
      !(await host.connection.isAntigravityConnectionEnabled()) ||
      !available() ||
      !permitted() ||
      callSignal.aborted
    )
      return false;
    return schemas.isCurrent(decided.entry)
      ? true
      : { refusal: 'The tool list changed while the call was approved.' };
  };
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    proxy.unregisterRoutesForSession(ownerId);
    try {
      await broker?.revokeStdioMcpRoutes(ownerId);
    } finally {
      await rm(capabilityRoot, { recursive: true, force: true });
    }
  };
  const registeredUrls = new Set<string>();
  const namesByUrl = new Map<string, string>();
  const translate = async (
    server: string | undefined,
    tool: string,
    args: unknown,
    visibleTools?: ReadonlyMap<string, string>,
    grant?: number,
  ): Promise<McpToolCallTranslation> => {
    const usable = (): boolean => !!server && available() && permitted();
    if (!usable()) throw new Error('The selected MCP route is unavailable.');
    const generation = getAntigravityConnectionGeneration();
    if (
      !(await host.connection.isAntigravityConnectionEnabled()) ||
      !server ||
      !usable()
    )
      throw new Error('The selected MCP route is unavailable.');
    const translated = schemas.translate(
      server,
      tool,
      args,
      visibleTools,
      grant,
    );
    return 'result' in translated
      ? {
          ...translated,
          current: (): boolean =>
            getAntigravityConnectionGeneration() === generation &&
            usable() &&
            (translated.current?.() ?? true),
        }
      : translated;
  };
  proxy.setSessionToolCallTransform(ownerId, async (call) => {
    const server = namesByUrl.get(call.proxyUrl);
    if (call.preflight) {
      if (!server || !available() || !permitted())
        throw new Error('The selected MCP route is unavailable.');
      const generation = getAntigravityConnectionGeneration();
      if (
        !(await host.connection.isAntigravityConnectionEnabled()) ||
        !available() ||
        !permitted()
      )
        throw new Error('The selected MCP route is unavailable.');
      return {
        result: { content: [] },
        current: (): boolean =>
          getAntigravityConnectionGeneration() === generation &&
          available() &&
          permitted(),
      };
    }
    return translate(
      server,
      call.tool,
      call.args,
      call.visibleTools,
      call.grant,
    );
  });
  proxy.setSessionToolCallGate(ownerId, (call) => {
    const name = namesByUrl.get(call.proxyUrl);
    return name ? gate(name, call.tool, call.args) : Promise.resolve(false);
  });
  proxy.setSessionToolListTransform(ownerId, ({ proxyUrl, ...page }) => {
    const name = namesByUrl.get(proxyUrl);
    if (!name || !available())
      throw new Error('The selected MCP route is unavailable.');
    return schemas.advertise(name, page);
  });
  try {
    signal.throwIfAborted();
    const context = await host.plugins.resolveEffectiveChatPluginContext(
      options.pluginSelections,
      options,
      options.applyGlobalPluginDefaults,
    );
    const resolved =
      hasAnySelections(context.selections) || options.packageOverlay
        ? await host.plugins.resolvePlugins(
            context.selections,
            options.projectId,
            options.worktreeId,
            options.chatId,
            {
              purpose: 'antigravity-session',
              installExternalPlugins: true,
              enableHttpMcpProxy: true,
              skipMcpServers: input.includeMcp === false,
              sessionId: ownerId,
              preferences: context.preferences,
              packageOverlay: options.packageOverlay,
              ...unattendedPluginOptions(options),
              mcpHttpProxyService: {
                ensureStarted: (port) => proxy.ensureStarted(port),
                registerRoute: async (route) => {
                  signal.throwIfAborted();
                  const id = await proxy.registerRoute({
                    ...route,
                    sessionId: ownerId,
                    requireToolCallGate: true,
                  });
                  if (!available()) {
                    proxy.unregisterRoute(id);
                    throw new Error(
                      'Antigravity extension selection was cancelled.',
                    );
                  }
                  registeredUrls.add(proxy.getProxyUrl(id));
                  return id;
                },
                unregisterRoute: (id) => proxy.unregisterRoute(id),
                getProxyUrl: (id) => proxy.getProxyUrl(id),
              },
            },
          )
        : undefined;
    signal.throwIfAborted();
    if (!available()) throw new Error('The owning Google turn has ended.');
    const prepared = await prepareAntigravityCapabilities({
      root: capabilityRoot,
      projection:
        resolved?.cursorCapabilities ?? emptyCursorCapabilityProjection(),
      signal,
    });
    const servers: McpServer[] = [];
    const selectedMcp: AntigravitySelectedMcp[] = [];
    const notices = [
      ...(resolved?.warnings ?? []),
      ...(resolved?.cursorNotices ?? []),
      ...prepared.notices,
    ];
    const reserved = new Set(
      Object.values(cursorCanopyMcpServerNames()).concat(
        Object.values(cursorCanopyMcpServerNames('app-advisor')),
        Object.values(cursorCanopyMcpServerNames('pipeline-editor')),
      ),
    );
    const selectedServers =
      input.includeMcp === false ? {} : (resolved?.mcpServers ?? {});
    if (input.includeMcp === false)
      notices.push(
        'This step does not load MCP servers because it cannot call them.',
      );
    for (const [name, raw] of Object.entries(selectedServers)) {
      signal.throwIfAborted();
      const parsed = definitionSchema.safeParse(raw);
      if (
        !parsed.success ||
        reserved.has(name) ||
        !/^[a-zA-Z0-9_-]+$/.test(name)
      )
        throw new Error(
          'Antigravity received an invalid selected MCP definition.',
        );
      const definition = parsed.data;
      if (definition.enabled === false) continue;
      if (
        definition.allowedTools !== undefined ||
        definition.disabledTools !== undefined ||
        definition.enabled_tools !== undefined ||
        definition.disabled_tools !== undefined ||
        definition.default_tools_approval_mode !== undefined ||
        definition.tools !== undefined
      )
        throw new Error(
          `Antigravity cannot apply the selected tool filters for ${name}.`,
        );
      if (definition.type === 'http') {
        if (!definition.url || !registeredUrls.has(definition.url))
          throw new Error(
            `MCP server ${name} requires an approval-gated host route.`,
          );
        namesByUrl.set(definition.url, name);
        const server: McpServer = {
          type: 'http',
          name,
          url: definition.url,
          headers: [],
        };
        servers.push(server);
        selectedMcp.push({
          name,
          transport: 'http',
          identity: mcpIdentity(
            resolved?.mcpCapabilityIdentities?.[name],
            definition,
          ),
          server,
          listedTools: () => {
            const since = schemas.listingMark(name);
            return (): Tool[] | undefined => schemas.listedTools(name, since);
          },
        });
      } else if (
        (definition.type === undefined || definition.type === 'stdio') &&
        definition.command
      ) {
        broker ??= await host.mcp.getStdioMcpBroker();
        const bundled = getBundledBinaryMember(definition.command);
        const route = await broker.registerStdioMcpRoute(
          {
            ownerId,
            routeKey: name,
            command: bundled
              ? resolveBundledBinary(bundled).path
              : definition.command,
            args: definition.args ?? [],
            cwd: definition.cwd ?? options.cwd,
            baseEnv: Object.fromEntries(
              Object.entries(
                getEnhancedEnv({
                  environment: false,
                  includeCanopySecrets: false,
                }),
              ).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === 'string',
              ),
            ),
            env: definition.env,
          },
          {
            signal,
            toolCallGate: (call) =>
              gate(name, call.toolName, call.arguments, call.signal),
            toolCallTransform: (call) =>
              translate(name, call.toolName, call.arguments),
            toolListTransform: (page) => {
              if (!available())
                throw new Error('The selected MCP route is unavailable.');
              return schemas.advertise(name, page);
            },
          },
        );
        const server: McpServer = {
          name,
          command: route.command,
          args: route.args,
          env: ['TMPDIR', 'TMP', 'TEMP'].map((name) => ({
            name,
            value: tmpdir(),
          })),
        };
        servers.push(server);
        selectedMcp.push({
          name,
          transport: 'stdio',
          identity: mcpIdentity(
            resolved?.mcpCapabilityIdentities?.[name],
            definition,
          ),
          server,
          listedTools: () => {
            const since = schemas.listingMark(name);
            return (): Tool[] | undefined => schemas.listedTools(name, since);
          },
        });
      } else if (
        definition.type === 'sse' &&
        input.skipUnsupportedMcp !== false
      ) {
        notices.push(
          `MCP server ${name} was skipped because Antigravity does not support SSE servers.`,
        );
      } else if (definition.type === 'sse')
        throw new Error(
          `MCP server ${name} uses SSE, which Google workflow steps cannot load. Remove it from the step.`,
        );
      else
        throw new Error(
          `MCP server ${name} has no supported approval-gated transport.`,
        );
    }
    signal.throwIfAborted();
    const finalNotices = [
      ...new Set(
        notices.map((notice) => notice.split('Cursor').join('Antigravity')),
      ),
    ];
    const instructions = servers.length
      ? [
          prepared.instructions,
          'Use tool_search on each selected third-party MCP server to find its tools and input schemas. Use tool_call on the same server with the exact name and arguments.',
        ]
          .filter(Boolean)
          .join('\n')
      : prepared.instructions;
    return {
      ...prepared,
      servers,
      instructions,
      notices: finalNotices,
      snapshot: {
        selections: effectiveCapabilitySelections({
          chat: options.pluginSelections,
          effective: context.selections,
          optedOut: context.chatTombstones,
          packageOverlay: options.packageOverlay,
        }),
        content: {
          skills: prepared.skillIds,
          commands: prepared.commandIds,
          fingerprint: effectiveCapabilityDigest({
            instructions: capabilityInstructionIdentity(prepared.instructions, [
              capabilityRoot,
            ]),
            skills: prepared.skillIds,
            commands: prepared.commandIds,
          }),
        },
        files: (fileSignal) =>
          deliveredFiles(capabilityRoot, AbortSignal.any([signal, fileSignal])),
        selectedMcp,
        omitted: [
          ...UNLOADED_FACETS,
          ...finalNotices.map((reason) => ({
            subject: 'selection',
            reason: reason
              .split(capabilityRoot)
              .join('<selected capabilities>'),
          })),
        ],
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
