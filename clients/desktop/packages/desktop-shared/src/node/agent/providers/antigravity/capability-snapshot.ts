import type { McpServer } from '@agentclientprotocol/sdk/unstable';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  EFFECTIVE_CAPABILITY_SNAPSHOT_VERSION,
  effectiveCapabilityDigest,
  saveEffectiveCapabilitySnapshot,
  withoutSourceInputSchemaTools,
  type EffectiveCapabilityBinding,
  type EffectiveCapabilityGrants,
  type EffectiveCapabilityMcpServer,
  type EffectiveCapabilitySnapshot,
} from '@canopy/desktop-shared/node/capabilities/effective-snapshot';
import { readOpenCodeMcpSnapshot } from '@canopy/desktop-shared/node/opencode/mcp-snapshot';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { antigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import { ANTIGRAVITY_RUNTIME_VERSION } from '@canopy/desktop-shared/node/antigravity/runtime-metadata';
import type { AntigravityExtensionSnapshot } from './extensions';
import { antigravityProfileDirectory } from '@canopy/desktop-shared/node/antigravity/runtime';

const DISCOVERY_BUDGET_MS = 10_000;
const BUDGET_REASON = 'Not read within the evidence budget.';
const UNREADABLE_REASON = 'The tool list could not be read.';

export type AntigravityToolListCache = Map<string, readonly Tool[]>;

async function discover(
  server: McpServer,
  role: EffectiveCapabilityMcpServer['role'],
  identity: string,
  signal: AbortSignal,
  budget: AbortSignal,
  cache: AntigravityToolListCache | undefined,
  listedTools?: () => () => readonly Tool[] | undefined,
  historical = false,
): Promise<EffectiveCapabilityMcpServer> {
  const transport = 'command' in server ? 'stdio' : 'http';
  const cacheKey = role === 'selected' ? identity : undefined;
  const cached = cacheKey ? cache?.get(cacheKey) : undefined;
  if (cached)
    return { name: server.name, role, transport, identity, tools: [...cached] };
  try {
    const listed = listedTools?.();
    const [entry] = await readOpenCodeMcpSnapshot(
      [server],
      { [server.name]: identity },
      budget,
      (stdio) => Promise.resolve(stdio),
      'Antigravity',
    );
    const catalog = listed ? listed() : (entry?.tools ?? []);
    if (catalog === undefined) throw new Error(UNREADABLE_REASON);
    const tools = [...catalog];
    let cacheable = true;
    if (listed) {
      tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      effectiveCapabilityDigest([
        {
          name: server.name,
          identity,
          tools: historical ? withoutSourceInputSchemaTools(tools) : tools,
        },
      ]);
      if (historical)
        try {
          effectiveCapabilityDigest([{ name: server.name, identity, tools }]);
        } catch {
          cacheable = false;
        }
    }
    if (cacheKey && cacheable) cache?.set(cacheKey, tools);
    return { name: server.name, role, transport, identity, tools };
  } catch (error) {
    signal.throwIfAborted();
    if (!budget.aborted)
      antigravityHostPort().logging.warn(
        '[antigravity-snapshot] Tool list unreadable',
        {
          server: server.name,
          error,
        },
      );
    return {
      name: server.name,
      role,
      transport,
      identity,
      tools: null,
      unavailable: budget.aborted ? BUDGET_REASON : UNREADABLE_REASON,
    };
  }
}

export async function captureAntigravityCapabilitySnapshot(input: {
  appServers: readonly McpServer[];
  extensions: AntigravityExtensionSnapshot;
  grants: EffectiveCapabilityGrants;
  signal: AbortSignal;
  stop?: AbortSignal;
  toolLists?: AntigravityToolListCache;
  budgetMs?: number;
  historical?: boolean;
}): Promise<EffectiveCapabilitySnapshot> {
  const budget = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(input.budgetMs ?? DISCOVERY_BUDGET_MS),
    ...(input.stop ? [input.stop] : []),
  ]);
  const [files, mcp] = await Promise.all([
    input.extensions.files(budget).then(
      (files): { files: Record<string, string> } | { reason: string } => ({
        files,
      }),
      (error: unknown) => {
        input.signal.throwIfAborted();
        if (budget.aborted) return { reason: BUDGET_REASON };
        antigravityHostPort().logging.warn(
          '[antigravity-snapshot] Files unreadable',
          error,
        );
        return { reason: 'The delivered files could not be read.' };
      },
    ),
    Promise.all([
      ...input.appServers.map((server) =>
        discover(
          server,
          'app',
          `app:${input.grants.toolSurface}:${server.name}`,
          input.signal,
          budget,
          undefined,
        ),
      ),
      ...input.extensions.selectedMcp.map((entry) =>
        discover(
          entry.server,
          'selected',
          entry.identity,
          input.signal,
          budget,
          input.toolLists,
          entry.listedTools,
          input.historical === true,
        ),
      ),
    ]),
  ]);
  const app = mcp.filter((server) => server.role === 'app');
  const listed =
    app.length > 0 && app.every((server) => server.tools !== null)
      ? app.flatMap((server) =>
          (server.tools ?? []).flatMap((tool) =>
            Object.values(CANOPY_INJECTED_TOOL_REGISTRY)
              .filter((entry) => entry.displayName === tool.name)
              .map((entry) => entry.canonicalKey),
          ),
        )
      : undefined;
  return {
    version: EFFECTIVE_CAPABILITY_SNAPSHOT_VERSION,
    harness: 'antigravity',
    runtimeVersion: ANTIGRAVITY_RUNTIME_VERSION,
    selections: input.extensions.selections,
    grants: listed
      ? { ...input.grants, appTools: [...new Set(listed)].sort() }
      : input.grants,
    content: {
      ...input.extensions.content,
      files: 'files' in files ? files.files : {},
    },
    mcp,
    omitted: [
      ...input.extensions.omitted,
      ...('reason' in files
        ? [{ subject: 'delivered file digests', reason: files.reason }]
        : []),
    ],
    complete: 'files' in files && mcp.every((server) => server.tools !== null),
    sourceInputSchemas: 1,
  };
}

export function saveAntigravityCapabilitySnapshot(
  nativeSessionId: string,
  snapshot: EffectiveCapabilitySnapshot,
  signal: AbortSignal,
): Promise<EffectiveCapabilityBinding> {
  return saveEffectiveCapabilitySnapshot(
    antigravityProfileDirectory(),
    nativeSessionId,
    snapshot,
    signal,
  );
}
