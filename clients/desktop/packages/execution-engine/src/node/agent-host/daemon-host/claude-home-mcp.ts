import { readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { readClaudeStateFileSync } from './claude-settings-file-sync';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import type {
  McpHttpServerConfig,
  McpSSEServerConfig,
  McpStdioServerConfig,
} from '@anthropic-ai/claude-agent-sdk';
import { parseClaudeJsonFile } from '../../plugins/claude-mod-admission';
import {
  approvedProjectMcpServers,
  type ClaudeProjectFolders,
} from './claude-mcp-approval';
import { claudeConfigDirs } from './plugin-free-session';

type Environment = Readonly<Record<string, string | undefined>>;

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const unique = (names: readonly string[]): string[] => [...new Set(names)];

const namesIn = (servers: unknown): string[] =>
  unique(
    Array.from(
      JSON.stringify(servers).matchAll(REFERENCE),
      ([, name = '']) => name,
    ),
  );

export type ClaudeOwnServer =
  | McpStdioServerConfig
  | McpHttpServerConfig
  | McpSSEServerConfig;

const isText = (value: unknown): value is string => typeof value === 'string';

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);

const isTextMap = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every(isText);

function ownServerOf(server: unknown): ClaudeOwnServer | undefined {
  if (!isRecord(server)) return undefined;
  const {
    type = 'stdio',
    command,
    args = [],
    env = {},
    url,
    headers = {},
    timeout,
    alwaysLoad,
    ...others
  } = server;
  if (
    Object.keys(others).length > 0 ||
    (timeout !== undefined && typeof timeout !== 'number') ||
    (alwaysLoad !== undefined && typeof alwaysLoad !== 'boolean')
  )
    return undefined;
  const limits = {
    ...(timeout !== undefined && { timeout }),
    ...(alwaysLoad !== undefined && { alwaysLoad }),
  };
  if (type === 'stdio')
    return isText(command) && isTextList(args) && isTextMap(env)
      ? { type, command, args, env, ...limits }
      : undefined;
  return (type === 'http' || type === 'sse') &&
    isText(url) &&
    isTextMap(headers)
    ? { type, url, headers, ...limits }
    : undefined;
}

const textForRules = (server: ClaudeOwnServer): readonly string[] =>
  'command' in server ? [server.command, ...(server.args ?? [])] : [server.url];

export const ownServerVariableNames = ({
  ownServers = {},
}: ClaudeHomeMcp): string[] => namesIn(ownServers);

export function ownServersWith(
  { ownServers = {}, rulesNameServersByText }: ClaudeHomeMcp,
  variables: Readonly<Record<string, string>>,
): Record<string, ClaudeOwnServer> {
  const given = new Map(
    Object.entries(variables).filter(([, value]) => !value.includes('${')),
  );
  const fill = (text: string): string =>
    text.replace(
      REFERENCE,
      (reference, name: string) => given.get(name) ?? reference,
    );
  const fillAll = (
    texts: Record<string, string> = {},
  ): Record<string, string> =>
    Object.fromEntries(
      Object.entries(texts).map(([name, text]) => [name, fill(text)]),
    );
  const filled = (server: ClaudeOwnServer): ClaudeOwnServer =>
    'command' in server
      ? {
          ...server,
          command: fill(server.command),
          args: (server.args ?? []).map(fill),
          env: fillAll(server.env),
        }
      : { ...server, url: fill(server.url), headers: fillAll(server.headers) };
  const isGiven = (part: unknown): boolean =>
    namesIn(part).some((each) => given.has(each));
  return Object.fromEntries(
    Object.entries(ownServers).flatMap(([name, server]) =>
      isGiven(server) &&
      !(rulesNameServersByText && isGiven(textForRules(server)))
        ? [[name, filled(server)]]
        : [],
    ),
  );
}

function parsed(file: string): Readonly<Record<string, unknown>> {
  try {
    const value = parseClaudeJsonFile(readClaudeStateFileSync(file));
    return isRecord(value) ? value : {};
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError) throw error;
    return {};
  }
}

function ownServers(
  file: string,
  projectRoot: string,
): { readonly everywhere: unknown; readonly here: unknown } {
  const { mcpServers, projects } = parsed(file);
  const project = isRecord(projects) ? projects[projectRoot] : undefined;
  return {
    everywhere: mcpServers,
    here: isRecord(project) ? project.mcpServers : undefined,
  };
}

function clearOwnServers(
  configs: readonly ReturnType<typeof ownServers>[],
  ofProject: ReadonlySet<string>,
): Record<string, ClaudeOwnServer> {
  const entries = (servers: unknown): [string, unknown][] =>
    isRecord(servers) ? Object.entries(servers) : [];
  const found = configs.flatMap(({ everywhere, here }) => {
    const local = entries(here);
    const taken = new Set([...ofProject, ...local.map(([name]) => name)]);
    return [
      ...local,
      ...entries(everywhere).filter(([name]) => !taken.has(name)),
    ];
  });
  return Object.fromEntries(
    found.flatMap(([name, server]) => {
      const own = ownServerOf(server);
      const isOnlyOne = found.filter(([other]) => other === name).length === 1;
      return own && isOnlyOne ? [[name, own]] : [];
    }),
  );
}

const isAbsent = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes(String(Reflect.get(Object(error), 'code')));

function projectServers(folder: string): [string, unknown][] {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path.join(folder, '.mcp.json'));
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
  let config: unknown;
  try {
    config = parseClaudeJsonFile(bytes);
  } catch {
    const startsNothingLikeTheCli: [string, unknown][] = [];
    return startsNothingLikeTheCli;
  }
  const servers = isRecord(config) ? (config.mcpServers ?? {}) : undefined;
  if (!isRecord(servers)) throw new Error('A .mcp.json file is unclear.');
  return Object.entries(servers);
}

export function foldersAbove(cwd: string): string[] {
  const folders = new Set<string>();
  for (const start of [path.resolve(cwd), realpathSync(cwd)])
    for (let folder = start; ; folder = path.dirname(folder)) {
      folders.add(folder);
      if (path.dirname(folder) === folder) break;
    }
  return [...folders];
}

export interface ClaudeHomeMcp {
  readonly variableNames: readonly string[];
  readonly unapprovedServers: readonly string[];
  readonly ownServers?: Readonly<Record<string, ClaudeOwnServer>>;
  readonly rulesNameServersByText?: boolean;
}

export function homeMcpOf(
  project: ClaudeProjectFolders,
  environment: Environment,
  pluginServers: readonly unknown[] = [],
): ClaudeHomeMcp | undefined {
  const { cwd, gitRoot, mainRoot } = project;
  let projectRoot: string;
  let servers: [string, unknown][];
  try {
    projectRoot = mainRoot ?? gitRoot ?? realpathSync(cwd);
    servers = foldersAbove(cwd).flatMap(projectServers);
  } catch {
    return undefined;
  }
  const named = environment.CLAUDE_CONFIG_DIR;
  const configDirs = named ? [named] : claudeConfigDirs(environment);
  const globalConfigs = configDirs.flatMap((dir) => [
    ...(named ? [] : [path.join(path.dirname(dir), '.claude.json')]),
    path.join(dir, '.claude.json'),
  ]);
  const approved = approvedProjectMcpServers(
    project,
    configDirs,
    globalConfigs,
  );
  const own = globalConfigs.map((file) => ownServers(file, projectRoot));
  return {
    variableNames: namesIn([
      ...own.flatMap(({ everywhere, here }) => [everywhere, here]),
      ...servers.flatMap(([name, server]) => (approved(name) ? [server] : [])),
      ...pluginServers,
    ]),
    ownServers: clearOwnServers(own, new Set(servers.map(([name]) => name))),
    unapprovedServers: unique(
      servers.map(([name]) => name).filter((name) => !approved(name)),
    ),
  };
}
