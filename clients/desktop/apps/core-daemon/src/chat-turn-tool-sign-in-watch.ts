import { randomUUID } from 'node:crypto';
import {
  managedMcpProxyServerDigest,
  turnMcpRouteContentId,
} from '@canopy/core-runtime/node/mcp-oauth/server-identity';
import {
  readCodexDynamicToolItem,
  readMessageContent,
  readToolResultEntries,
} from '@canopy/core-runtime/node/agent/tool-result-entries';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  classifyGitHubIntegrationAuthFailure,
  classifyMcpAuthFailure,
  isReadOnlyToolName,
  readMcpPermissionRefusal,
  type AuthDependencyFailure,
  type CanopyAuthFailureEventData,
} from '@canopy/protocol/auth-recovery';
import type { WorkerAgentTurnMcpServer } from '@canopy/protocol/canopy-core';
import { readManagedMcpServerNameDigest } from '@canopy/protocol/mcp-servers';

const GITHUB_WATCH_TOOL = /(?:^|__)WatchGitHubItems$/;
const GITHUB_GOES_ON_BY_ITSELF = false;
const REFUSED_LOGIN =
  'OAuth token was rejected by the upstream MCP server (HTTP 401).';
const REFUSED_PERMISSION =
  'OAuth token was rejected by the upstream MCP server (HTTP 403).';
const CLOCK_SLACK_MS = 1_000;
const REFUSALS_KEPT = 256;
const TOOLS_KEPT = 512;

export interface ToolSignInMcpRefusal {
  readonly serverId: string;
  readonly configId: string;
  readonly upstreamUrl: string;
  readonly headerNames?: readonly string[];
  readonly displayName: Promise<string | undefined>;
}

export interface ToolSignInMcpRefusals {
  note(refusal: ToolSignInMcpRefusal): void;
  since(at: number): readonly ToolSignInMcpRefusal[];
}

export function createToolSignInMcpRefusals(
  now: () => number,
): ToolSignInMcpRefusals {
  const refusals: { at: number; refusal: ToolSignInMcpRefusal }[] = [];
  return {
    note: (refusal) => {
      refusals.push({ at: now(), refusal });
      if (refusals.length > REFUSALS_KEPT) refusals.shift();
    },
    since: (start) =>
      refusals
        .filter(({ at }) => at >= start - CLOCK_SLACK_MS)
        .map(({ refusal }) => refusal),
  };
}

function routeIds(refusal: ToolSignInMcpRefusal): readonly string[] {
  const { headerNames, serverId, configId, upstreamUrl } = refusal;
  if (!headerNames) return [];
  try {
    return [true, false].map((oauthRequired) =>
      turnMcpRouteContentId({
        serverId,
        configId,
        upstreamUrl,
        headerNames,
        authSupplier: 'oauth',
        oauthEnabled: true,
        oauthRequired,
      }),
    );
  } catch {
    return [];
  }
}

export function refusalNamesServer(
  refusal: ToolSignInMcpRefusal,
  serverName: string,
  servers: readonly WorkerAgentTurnMcpServer[],
): boolean {
  const digest = readManagedMcpServerNameDigest(serverName);
  if (
    digest !== null &&
    digest === managedMcpProxyServerDigest(refusal.serverId, refusal.configId)
  )
    return true;
  const server = servers.find(({ name }) => name === serverName);
  return (
    server?.kind === 'route' && routeIds(refusal).includes(server.contentId)
  );
}

interface ToolUse {
  readonly name: string;
  readonly batch: string;
  readonly startedAt: number;
  readonly query?: string;
}

export interface ToolSignInNeed {
  readonly events: readonly CanopyAuthFailureEventData[];
  readonly repeatsNothing: boolean;
}

export interface GitHubRefusal {
  readonly code: string;
  readonly message: string;
}

export interface ToolSignInSeen {
  readonly notes: readonly CanopyAuthFailureEventData[];
  readonly need?: () => Promise<ToolSignInNeed>;
}

export interface ToolSignInWatch {
  gitHubRefused(refusal: GitHubRefusal): void;
  observe(data: unknown): ToolSignInSeen;
}

function resultTexts(data: unknown): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  for (const entry of readMessageContent(data) ?? []) {
    if (!isRecord(entry) || typeof entry.tool_use_id !== 'string') continue;
    const { content } = entry;
    const parts: readonly unknown[] = Array.isArray(content) ? content : [];
    const first = typeof content === 'string' ? { text: content } : parts[0];
    if (isRecord(first) && typeof first.text === 'string')
      texts.set(entry.tool_use_id, first.text);
  }
  return texts;
}

const APP_SERVER_NAME = /^app(?:dyn|proxy|plugin)-(.+)--[0-9a-f]{16}$/;

function namedByTheApp(said: string, serverName: string): string {
  const label = APP_SERVER_NAME.exec(serverName)?.[1] ?? serverName;
  const slug = said
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const fits = slug ? `-${label}-`.includes(`-${slug}-`) : label === 'server';
  return fits ? said : label;
}

const NOT_CLAUDE_CODES_OWN =
  /^(?:claude\.ai |plugin:|app(?:dyn|proxy|plugin)-)/;
const GENERIC_NAME_WORDS = new Set(['api', 'app', 'mcp', 'remote', 'server']);

function toolSegment(serverName: string): string {
  return serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function wordsOf(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function searchNamesServer(query: string, serverName: string): boolean {
  const asked = new Set(wordsOf(query));
  const name = wordsOf(serverName);
  const telling = name.filter((word) => !GENERIC_NAME_WORDS.has(word));
  const needed = telling.length > 0 ? telling : name;
  return needed.length > 0 && needed.every((word) => asked.has(word));
}

function signedOutServers(data: unknown): readonly string[] | undefined {
  if (
    !isRecord(data) ||
    data.type !== 'system' ||
    data.subtype !== 'init' ||
    !Array.isArray(data.mcp_servers)
  )
    return undefined;
  const servers: readonly unknown[] = data.mcp_servers;
  return servers.flatMap((server) =>
    isRecord(server) &&
    typeof server.name === 'string' &&
    server.status === 'needs-auth'
      ? [server.name]
      : [],
  );
}

function serversToSignInTo(data: unknown): ReadonlyMap<string, string[]> {
  const named = new Map<string, string[]>();
  const metas: readonly unknown[] =
    isRecord(data) && Array.isArray(data.tool_result_meta)
      ? data.tool_result_meta
      : [];
  for (const meta of metas) {
    if (!isRecord(meta) || typeof meta.id !== 'string') continue;
    const { remedy } = meta;
    if (!isRecord(remedy) || remedy.kind !== 'mcp_needs_auth') continue;
    const servers: readonly unknown[] = Array.isArray(remedy.servers)
      ? remedy.servers
      : [];
    named.set(
      meta.id,
      servers.filter((name) => typeof name === 'string'),
    );
  }
  return named;
}

function serversWithFoundTools(
  data: unknown,
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, readonly string[]>();
  for (const entry of readMessageContent(data) ?? []) {
    if (!isRecord(entry) || typeof entry.tool_use_id !== 'string') continue;
    const parts: readonly unknown[] = Array.isArray(entry.content)
      ? entry.content
      : [];
    found.set(
      entry.tool_use_id,
      parts.flatMap((part) => {
        if (!isRecord(part) || typeof part.tool_name !== 'string') return [];
        const [prefix, server] = part.tool_name.split('__');
        return prefix === 'mcp' && server ? [server] : [];
      }),
    );
  }
  return found;
}

export function createToolSignInWatch(options: {
  readonly refusals: Pick<ToolSignInMcpRefusals, 'since'>;
  readonly servers: () => readonly WorkerAgentTurnMcpServer[];
  readonly now: () => number;
}): ToolSignInWatch {
  const tools = new Map<string, ToolUse>();
  let gitHub: AuthDependencyFailure | undefined;
  let signedOut: readonly string[] = [];
  const claudeServersShown = new Set<string>();

  const remember = (
    id: string,
    name: string,
    batch: string,
    query?: string,
  ): void => {
    if (tools.has(id)) return;
    tools.set(id, {
      name,
      batch,
      startedAt: options.now(),
      ...(query !== undefined && { query }),
    });
    for (const oldest of tools.keys()) {
      if (tools.size <= TOOLS_KEPT) break;
      tools.delete(oldest);
    }
  };
  const noteTools = (data: unknown): void => {
    const item = readCodexDynamicToolItem(data);
    if (item) return remember(item.toolUseId, item.tool, 'codex');
    const message = isRecord(data) ? data.message : undefined;
    const batch =
      isRecord(message) && typeof message.id === 'string'
        ? message.id
        : randomUUID();
    for (const entry of readMessageContent(data) ?? [])
      if (
        isRecord(entry) &&
        entry.type === 'tool_use' &&
        typeof entry.id === 'string' &&
        typeof entry.name === 'string'
      )
        remember(
          entry.id,
          entry.name,
          batch,
          entry.name === 'ToolSearch' &&
            isRecord(entry.input) &&
            typeof entry.input.query === 'string'
            ? entry.input.query
            : undefined,
        );
  };
  const claudeServerNote = (
    toolUseId: string,
    tool: ToolUse,
    refusedBy: readonly string[],
    foundOn: readonly string[],
  ): CanopyAuthFailureEventData | undefined => {
    const { query } = tool;
    const segment = tool.name.startsWith('mcp__')
      ? tool.name.split('__')[1]
      : undefined;
    const wanted =
      refusedBy.length > 0
        ? refusedBy
        : signedOut.filter((name) =>
            query === undefined
              ? segment === toolSegment(name)
              : searchNamesServer(query, name) &&
                !foundOn.some((server) => searchNamesServer(server, name)),
          );
    const attached = new Set(options.servers().map(({ name }) => name));
    const failures = wanted
      .filter(
        (name) =>
          !attached.has(name) &&
          !NOT_CLAUDE_CODES_OWN.test(name) &&
          !claudeServersShown.has(name),
      )
      .map((name): AuthDependencyFailure => ({
        dependencyClass: 'mcp',
        dependencyId: `claude-code:${name}`,
        displayName: name,
        failureClass:
          refusedBy.length > 0 ? 'reauthorization_required' : 'unauthenticated',
        recovery: { kind: 'claude_mcp', serverName: name },
      }));
    const [failure] = failures;
    if (!failure) return undefined;
    for (const { displayName } of failures) claudeServersShown.add(displayName);
    return {
      type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
      toolUseId,
      failure,
      failures,
    };
  };
  const permissionNote = (
    toolUseId: string,
    tool: ToolUse,
    text: string | undefined,
  ): CanopyAuthFailureEventData | undefined => {
    const said = text && readMcpPermissionRefusal(text);
    if (!said || !tool.name.startsWith('mcp__')) return undefined;
    const name = tool.name.split('__')[1];
    const server = options
      .servers()
      .find((each) => each.kind === 'route' && each.name === name);
    if (!server) return undefined;
    const failure: AuthDependencyFailure = {
      dependencyClass: 'mcp',
      dependencyId: server.name,
      displayName: namedByTheApp(said, server.name),
      failureClass: 'insufficient_scope',
      recovery: { kind: 'none' },
      detail: REFUSED_PERMISSION,
    };
    return {
      type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
      toolUseId,
      failure,
      failures: [failure],
    };
  };
  const refusedLogins = (tool: ToolUse): readonly ToolSignInMcpRefusal[] => {
    const serverName = tool.name.startsWith('mcp__')
      ? tool.name.split('__')[1]
      : undefined;
    if (!serverName) return [];
    const servers = options.servers();
    const found = options.refusals
      .since(tool.startedAt)
      .filter((refusal) => refusalNamesServer(refusal, serverName, servers));
    return found.slice(-1);
  };

  return {
    gitHubRefused: ({ code, message }) => {
      gitHub =
        classifyGitHubIntegrationAuthFailure({ code, diagnostic: message }) ??
        undefined;
    },
    observe: (data) => {
      noteTools(data);
      signedOut = signedOutServers(data) ?? signedOut;
      const refusedBy = serversToSignInTo(data);
      const foundTools = serversWithFoundTools(data);
      const results = readToolResultEntries(data);
      const texts = resultTexts(data);
      const notes: CanopyAuthFailureEventData[] = [];
      const done = new Set(results.map(({ toolUseId }) => toolUseId));
      const refused: {
        toolUseId: string;
        tool: ToolUse;
        failure: () => Promise<AuthDependencyFailure | null>;
        repeatsNothing: boolean;
      }[] = [];
      for (const { toolUseId, isError } of results) {
        const tool = tools.get(toolUseId);
        if (!tool) continue;
        if (isError || tool.query !== undefined) {
          const claudeNote = claudeServerNote(
            toolUseId,
            tool,
            refusedBy.get(toolUseId) ?? [],
            foundTools.get(toolUseId) ?? [],
          );
          if (claudeNote) {
            notes.push(claudeNote);
            continue;
          }
        }
        if (!isError) continue;
        if (GITHUB_WATCH_TOOL.test(tool.name)) {
          const failure = gitHub;
          if (!failure) continue;
          gitHub = undefined;
          refused.push({
            toolUseId,
            tool,
            failure: () => Promise.resolve(failure),
            repeatsNothing: GITHUB_GOES_ON_BY_ITSELF,
          });
          continue;
        }
        const note = permissionNote(toolUseId, tool, texts.get(toolUseId));
        if (note) {
          notes.push(note);
          continue;
        }
        for (const refusal of refusedLogins(tool))
          refused.push({
            toolUseId,
            tool,
            failure: async () =>
              classifyMcpAuthFailure({
                serverId: refusal.serverId,
                configId: refusal.configId,
                displayName:
                  (await refusal.displayName.catch(() => undefined)) ??
                  'MCP server',
                statusCode: 401,
                diagnostic: REFUSED_LOGIN,
              }),
            repeatsNothing: isReadOnlyToolName(
              tool.name.split('__').slice(2).join('__'),
            ),
          });
      }
      const openBatches = new Set(
        [...tools]
          .filter(([toolUseId]) => !done.has(toolUseId))
          .map(([, { batch }]) => batch),
      );
      for (const toolUseId of done) tools.delete(toolUseId);
      if (refused.length === 0) return { notes };
      const repeatsNothing = refused.every(
        (each) => each.repeatsNothing && !openBatches.has(each.tool.batch),
      );
      const need = async (): Promise<ToolSignInNeed> => {
        const events: CanopyAuthFailureEventData[] = [];
        for (const { toolUseId, failure } of refused) {
          const found = await failure();
          if (found)
            events.push({
              type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
              toolUseId,
              failure: found,
              failures: [found],
            });
        }
        return { events, repeatsNothing };
      };
      return { notes, need };
    },
  };
}
