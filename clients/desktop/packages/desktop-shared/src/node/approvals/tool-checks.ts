import { webSearchTextForCard } from '@canopy/core-runtime/node/agent/secrets';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { realpath } from 'node:fs/promises';
import * as nodePath from 'node:path';
import { approvalFileChangeForClaudeTool } from '@canopy/protocol/approvals';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '../../types';
import { suggestedCommandPattern } from '../../lib/approval-engine';
import { agentToolPath, hasUnclearSpelling } from './paths';

interface ClaudeToolApprovalRequirement {
  check: ApprovalCheck;
  details: ApprovalRequestDetails;
  suggestedTarget: ApprovalRuleTarget;
  titleTool?: string;
}

interface ClaudeToolCheckResult extends ClaudeToolApprovalRequirement {
  additionalRequirements?: ClaudeToolApprovalRequirement[];
  failClosedReason?: string;
}

export interface ClaudeToolCheckOptions {
  readonly mcpServers?: Iterable<string>;
  readonly toolFolder?: string | null;
}

function toolFallback(toolName: string): ClaudeToolCheckResult {
  return {
    check: { kind: 'tool', toolName },
    details: { kind: 'tool', toolName },
    suggestedTarget: { kind: 'tool', toolName },
  };
}

const CLAUDE_SKILL_DISPLAY_NAME_MAX_LENGTH = 80;

const CLAUDE_SKILL_NAME_PATTERN = /^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?$/;

function checkForSkill(
  toolName: string,
  input: Record<string, unknown>,
): ClaudeToolCheckResult {
  const rawSkillName = input.skill;
  if (typeof rawSkillName !== 'string') {
    return toolFallback(toolName);
  }

  const skillName = rawSkillName.trim();
  if (!CLAUDE_SKILL_NAME_PATTERN.test(skillName)) {
    return toolFallback(toolName);
  }

  const displayName = skillName.slice(0, CLAUDE_SKILL_DISPLAY_NAME_MAX_LENGTH);
  return {
    ...toolFallback(toolName),
    details: { kind: 'tool', toolName: displayName },
    titleTool: `skill ${displayName}`,
  };
}

function commandSuggestedTarget(command: string): ApprovalRuleTarget {
  return { kind: 'command', pattern: suggestedCommandPattern(command) };
}

function checkForCommand(
  toolName: string,
  input: Record<string, unknown>,
  cwd?: string,
): ClaudeToolCheckResult {
  const command = input.command;
  if (typeof command !== 'string') {
    return toolFallback(toolName);
  }
  return {
    check: { kind: 'command', command, ...(cwd ? { cwd } : {}) },
    details: { kind: 'command', command },
    suggestedTarget: commandSuggestedTarget(command),
  };
}

export function approvalFileDisplayPath(
  providerPath: string,
  cwd: string | undefined,
  paths: Pick<
    typeof nodePath,
    'relative' | 'resolve' | 'isAbsolute' | 'sep'
  > = nodePath,
): string | undefined {
  if (!providerPath || !cwd) return undefined;
  const relative = paths.relative(cwd, paths.resolve(cwd, providerPath));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative)
  )
    return undefined;
  return relative;
}

function checkForFileWrite(
  toolName: string,
  path: unknown,
  input: Record<string, unknown>,
  cwd?: string,
): ClaudeToolCheckResult {
  if (typeof path !== 'string') {
    return toolFallback(toolName);
  }
  const displayPath = approvalFileDisplayPath(path, cwd);
  const change = approvalFileChangeForClaudeTool(toolName, input);
  return {
    check: { kind: 'file-write', path },
    details: {
      kind: 'file-write',
      path,
      ...(displayPath ? { displayPath } : {}),
      ...(change ? { change } : {}),
    },
    suggestedTarget: { kind: 'file-write', path: agentToolPath(path) },
  };
}

function checkForMultiEdit(
  toolName: string,
  input: Record<string, unknown>,
  cwd?: string,
): ClaudeToolCheckResult {
  const file = checkForFileWrite(toolName, input.file_path, input, cwd);
  return {
    ...toolFallback(toolName),
    ...(file.check.kind === 'file-write'
      ? { additionalRequirements: [file] }
      : {}),
  };
}

export function isContainedGlobPattern(pattern: unknown): pattern is string {
  return (
    typeof pattern === 'string' &&
    pattern === pattern.trim() &&
    !nodePath.isAbsolute(pattern) &&
    !nodePath.win32.isAbsolute(pattern) &&
    !pattern.startsWith('~') &&
    !pattern.split(/[\\/{},()|]/).includes('..') &&
    !pattern
      .replace(/\\(.)/g, '$1')
      .split(/[/{},()|]/)
      .includes('..') &&
    !/[{(|,]\s*(?:[\\/~]|[A-Za-z]:|\.(?:[.,})|\\/]|$))/.test(pattern)
  );
}

function isCertainReadPath(rawPath: string): boolean {
  return (
    !hasUnclearSpelling(rawPath) &&
    nodePath.isAbsolute(rawPath) &&
    !rawPath
      .split(/[\\/]/)
      .some((segment) => segment === '..' || segment.startsWith('~'))
  );
}

export function guardMappedReadPath(
  result: ClaudeToolCheckResult,
  rawPaths: readonly unknown[],
): ClaudeToolCheckResult {
  const { check, details } = result;
  const unclear = rawPaths.find(
    (value): value is string =>
      typeof value === 'string' && hasUnclearSpelling(value),
  );
  if (check.kind === 'file-write')
    return unclear === undefined
      ? result
      : {
          ...result,
          check: { ...check, path: unclear },
          details:
            details.kind === 'file-write'
              ? { ...details, path: unclear, displayPath: undefined }
              : details,
          suggestedTarget: { kind: 'file-write', path: agentToolPath(unclear) },
        };
  if (
    check.kind !== 'tool' ||
    (check.readPath === undefined &&
      check.unclearReadPath === undefined &&
      unclear === undefined)
  )
    return result;
  const defaultsToCwd = check.toolName === 'Glob' || check.toolName === 'Grep';
  if (
    (rawPaths.length > 0 || defaultsToCwd) &&
    rawPaths.every(
      (value) => typeof value === 'string' && isCertainReadPath(value),
    )
  )
    return result;
  const [rawPath, ...others] = rawPaths;
  const path =
    typeof rawPath === 'string'
      ? rawPath
      : details.kind === 'tool'
        ? details.path
        : undefined;
  return {
    ...result,
    check: {
      kind: 'tool',
      toolName: check.toolName,
      unclearReadPath:
        typeof rawPath === 'string' && others.length === 0 ? rawPath : null,
    },
    details:
      details.kind === 'tool'
        ? {
            kind: 'tool',
            toolName: details.toolName,
            ...(path !== undefined ? { path } : {}),
            ...(details.inputSummary !== undefined
              ? { inputSummary: details.inputSummary }
              : {}),
            ...(details.reason !== undefined ? { reason: details.reason } : {}),
          }
        : details,
  };
}

function readInputSummary(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  if (toolName !== 'Glob' && toolName !== 'Grep') return undefined;
  if (typeof input.pattern !== 'string') return undefined;
  if (toolName === 'Grep' && typeof input.glob === 'string' && input.glob)
    return `${input.pattern} in ${input.glob}`;
  return input.pattern;
}

function uncertainRead(
  rawPath: string,
  toolFolder: string | null | undefined,
): Pick<
  Extract<ApprovalCheck, { kind: 'tool' }>,
  'unclearReadPath' | 'readFolder'
> {
  if (toolFolder === undefined || nodePath.isAbsolute(agentToolPath(rawPath)))
    return { unclearReadPath: rawPath };
  return toolFolder !== null && nodePath.isAbsolute(toolFolder)
    ? { unclearReadPath: rawPath, readFolder: toolFolder }
    : { unclearReadPath: null };
}

export async function reportedToolFolder(
  reported: string | undefined,
  worktree: string | undefined,
): Promise<string | null> {
  if (reported === undefined || !nodePath.isAbsolute(reported)) return null;
  if (worktree === undefined) return reported;
  const real = await realpath(worktree).catch(() => undefined);
  if (real === undefined) return reported;
  const inside = nodePath.relative(real, reported);
  return inside === '..' ||
    inside.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(inside)
    ? reported
    : nodePath.join(worktree, inside);
}

function searchFolder(
  toolFolder: string | null | undefined,
  cwd: string | undefined,
): string | null | undefined {
  if (toolFolder === undefined) return cwd;
  return toolFolder !== null && nodePath.isAbsolute(toolFolder)
    ? toolFolder
    : null;
}

function checkForFileRead(
  toolName: string,
  rawPath: unknown,
  input: Record<string, unknown>,
  cwd?: string,
  toolFolder?: string | null,
): ClaudeToolCheckResult {
  if (typeof rawPath !== 'string') {
    return {
      ...toolFallback(toolName),
      check: { kind: 'tool', toolName, unclearReadPath: null },
    };
  }
  const readPath = isCertainReadPath(rawPath)
    ? nodePath.resolve(rawPath)
    : undefined;
  const containedPattern =
    toolName !== 'Glob' || isContainedGlobPattern(input.pattern);
  const displayPath = readPath
    ? (approvalFileDisplayPath(rawPath, cwd) ??
      (cwd !== undefined && rawPath === cwd ? '.' : undefined))
    : undefined;
  const inputSummary = readInputSummary(toolName, input);
  return {
    check: {
      kind: 'tool',
      toolName,
      ...(readPath && containedPattern
        ? { readPath }
        : uncertainRead(rawPath, toolFolder)),
    },
    details: {
      kind: 'tool',
      toolName,
      path: rawPath,
      ...(displayPath ? { displayPath } : {}),
      ...(inputSummary ? { inputSummary } : {}),
    },
    suggestedTarget: { kind: 'tool', toolName },
  };
}

function checkForNetwork(
  toolName: string,
  input: Record<string, unknown>,
): ClaudeToolCheckResult {
  return checkForNetworkUrl(toolName, input.url);
}

function checkForNetworkUrl(
  toolName: string,
  url: unknown,
): ClaudeToolCheckResult {
  if (typeof url !== 'string') {
    return toolFallback(toolName);
  }
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return toolFallback(toolName);
  }
  return {
    check: { kind: 'network', host },
    details: { kind: 'network', host },
    suggestedTarget: { kind: 'network', host },
  };
}

function networkRequirement(host: string): ClaudeToolApprovalRequirement {
  return {
    check: { kind: 'network', host },
    details: { kind: 'network', host },
    suggestedTarget: { kind: 'network', host },
  };
}

function webSearchDomainHost(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const candidate = value.trim().replace(/\.$/, '').toLowerCase();
  if (!candidate || candidate.includes('*')) {
    return undefined;
  }
  try {
    const parsed = new URL(`https://${candidate}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return parsed.hostname;
  } catch {
    return undefined;
  }
}

function webSearchQueryForCard(query: unknown): string {
  if (typeof query !== 'string') return '';
  const characters = Array.from(webSearchTextForCard(query));
  return characters.length > 200
    ? `${characters.slice(0, 199).join('')}…`
    : characters.join('');
}

function checkForWebSearch(
  input: Record<string, unknown>,
): ClaudeToolCheckResult {
  const query = webSearchQueryForCard(input.query);
  const searches = query ? `Searches the web for "${query}".` : undefined;
  const allowedDomains = input.allowed_domains;
  if (allowedDomains === undefined || allowedDomains === null) {
    return {
      check: { kind: 'network', host: '*', isGrant: true },
      details: {
        kind: 'network',
        host: '*',
        reason: `${searches ? `${searches} The search engine chooses the domains.` : 'Web search chooses its own domains.'} Remembering it allows network access to every site.`,
      },
      suggestedTarget: { kind: 'network', host: '*' },
    };
  }
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
    return {
      ...toolFallback('WebSearch'),
      failClosedReason:
        'WebSearch requires bounded allowed_domains for network approval.',
    };
  }
  const parsedHosts = allowedDomains.map(webSearchDomainHost);
  if (!parsedHosts.every((host): host is string => host !== undefined)) {
    return {
      ...toolFallback('WebSearch'),
      failClosedReason:
        'WebSearch contains an invalid or unsupported allowed domain.',
    };
  }
  const hosts = Array.from(new Set(parsedHosts));
  const [first, ...additional] = hosts.map(
    (host): ClaudeToolApprovalRequirement => {
      const requirement = networkRequirement(host);
      if (!searches) return requirement;
      const details: ApprovalRequestDetails = {
        kind: 'network',
        host,
        reason: searches,
      };
      return { ...requirement, details };
    },
  );
  return {
    ...first,
    ...(additional.length > 0 ? { additionalRequirements: additional } : {}),
  };
}

function checkForMcp(
  toolName: string,
  server: string,
  tool: string,
): ClaudeToolCheckResult {
  return {
    check: { kind: 'mcp', server, tool },
    details: { kind: 'mcp', server, tool },
    suggestedTarget: { kind: 'mcp', server, tool },
  };
}

export function approvalCheckForClaudeTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd?: string,
  options: ClaudeToolCheckOptions = {},
): ClaudeToolCheckResult {
  if (toolName === CANOPY_INJECTED_TOOL_REGISTRY.watch_command.claudeToolName)
    return checkForCommand(toolName, input, cwd);
  if (toolName === 'Bash') {
    return checkForCommand(toolName, input, cwd);
  }
  if (toolName === 'Monitor' && typeof input.command === 'string') {
    return checkForCommand(toolName, input, cwd);
  }
  if (
    toolName === 'Monitor' &&
    typeof input.ws === 'object' &&
    input.ws !== null &&
    !Array.isArray(input.ws)
  ) {
    const websocketUrl = 'url' in input.ws ? input.ws.url : undefined;
    return checkForNetworkUrl(toolName, websocketUrl);
  }
  if (toolName === 'Edit' || toolName === 'Write') {
    return checkForFileWrite(toolName, input.file_path, input, cwd);
  }
  if (toolName === 'MultiEdit') {
    return checkForMultiEdit(toolName, input, cwd);
  }
  if (toolName === 'NotebookEdit') {
    return checkForFileWrite(toolName, input.notebook_path, input, cwd);
  }
  if (toolName === 'WebFetch') {
    return checkForNetwork(toolName, input);
  }
  if (toolName === 'WebSearch') {
    return checkForWebSearch(input);
  }
  if (toolName === 'Skill') {
    return checkForSkill(toolName, input);
  }
  if (toolName === 'Read') {
    return checkForFileRead(
      toolName,
      input.file_path,
      input,
      cwd,
      options.toolFolder,
    );
  }
  if (toolName === 'NotebookRead') {
    return checkForFileRead(
      toolName,
      input.notebook_path,
      input,
      cwd,
      options.toolFolder,
    );
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    return checkForFileRead(
      toolName,
      input.path ?? searchFolder(options.toolFolder, cwd),
      input,
      cwd,
      options.toolFolder,
    );
  }
  const mcp = resolveClaudeMcpToolName(toolName, options.mcpServers);
  if (mcp?.kind === 'resolved')
    return checkForMcp(toolName, mcp.server, mcp.tool);
  if (mcp)
    return {
      ...toolFallback(toolName),
      failClosedReason: unresolvedMcpToolReason(toolName, mcp),
    };
  return toolFallback(toolName);
}

export interface ClaudeMcpToolSplit {
  readonly server: string;
  readonly tool: string;
}

export type ClaudeMcpToolIdentity =
  | ({ readonly kind: 'resolved' } & ClaudeMcpToolSplit)
  | {
      readonly kind: 'ambiguous';
      readonly candidates: readonly ClaudeMcpToolSplit[];
    }
  | {
      readonly kind: 'collision';
      readonly split: ClaudeMcpToolSplit;
      readonly servers: readonly string[];
    }
  | {
      readonly kind: 'unknown';
      readonly splits: readonly ClaudeMcpToolSplit[];
      readonly registered: boolean;
    };

export function claudeMcpServerSegment(name: string): string {
  const segment = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.startsWith('claude.ai ')
    ? segment.replace(/_+/g, '_').replace(/^_|_$/g, '')
    : segment;
}

export function resolveClaudeMcpToolName(
  toolName: string,
  registeredServers: Iterable<string> | undefined,
): ClaudeMcpToolIdentity | undefined {
  if (!toolName.startsWith('mcp__')) return undefined;
  const remainder = toolName.slice('mcp__'.length);
  const splits: ClaudeMcpToolSplit[] = [];
  for (
    let index = remainder.indexOf('__', 1);
    index > 0 && index < remainder.length - 2;
    index = remainder.indexOf('__', index + 1)
  )
    splits.push({
      server: remainder.slice(0, index),
      tool: remainder.slice(index + 2),
    });
  const [only] = splits;
  if (!only) return undefined;
  if (splits.length === 1) return { kind: 'resolved', ...only };
  if (registeredServers === undefined)
    return { kind: 'unknown', splits, registered: false };
  const bySegment = new Map<string, Set<string>>();
  for (const server of registeredServers) {
    const segment = claudeMcpServerSegment(server);
    bySegment.set(segment, (bySegment.get(segment) ?? new Set()).add(server));
  }
  const candidates = splits.filter((split) => bySegment.has(split.server));
  const [match] = candidates;
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  if (!match) return { kind: 'unknown', splits, registered: true };
  const servers = [...(bySegment.get(match.server) ?? [])];
  return servers.length > 1
    ? { kind: 'collision', split: match, servers }
    : { kind: 'resolved', ...match };
}

function joinList(items: readonly string[], conjunction = 'or'): string {
  const last = items[items.length - 1] ?? '';
  return items.length > 2
    ? `${items.slice(0, -1).join(', ')}, ${conjunction} ${last}`
    : items.join(` ${conjunction} `);
}

function describeMcpSplits(splits: readonly ClaudeMcpToolSplit[]): string {
  return joinList(
    splits.map(({ server, tool }) => `server "${server}" with tool "${tool}"`),
  );
}

export function unresolvedMcpToolReason(
  toolName: string,
  identity: Exclude<ClaudeMcpToolIdentity, { kind: 'resolved' }>,
): string {
  const opening = `Couldn't tell which MCP server runs ${toolName}`;
  if (identity.kind === 'collision')
    return `${opening}: servers ${joinList(
      identity.servers.map((server) => `"${server}"`),
      'and',
    )} ${identity.servers.length > 2 ? 'all' : 'both'} appear as "${identity.split.server}" in tool calls. Rename one of these servers.`;
  if (identity.kind === 'ambiguous')
    return `${opening}: it could be ${describeMcpSplits(identity.candidates)}, and ${identity.candidates.length > 2 ? 'all of these servers are' : 'both servers are'} connected. Rename a server so no server's name starts with another's followed by "__".`;
  if (identity.registered)
    return `${opening}: no connected server is named ${joinList(
      identity.splits.map(({ server }) => `"${server}"`),
    )}. Check that the server is connected, then try again.`;
  return `${opening}: it could be ${describeMcpSplits(identity.splits)}, and this chat couldn't list its connected servers to check. Rename the server or tool so its name has no "__".`;
}
