import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk/unstable';
import { BRAND } from '@canopy/brand/current';
import {
  cursorCanopyMcpServerNames,
  type CursorCanopyServerMode,
} from '../../lib/cursor-mcp-tool-call';

export async function resolveMcpExecutable(
  command: string,
  pathValue: string | undefined,
  cwd: string,
  fallbackCwd: string,
): Promise<string | null> {
  if (command.includes('\0') || command.length === 0) return null;
  const candidates = command.includes('/')
    ? [path.resolve(path.isAbsolute(cwd) ? cwd : fallbackCwd, command)]
    : (pathValue ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((directory) => path.join(directory, command));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value))
    if (typeof entry === 'string') result[key] = entry;
  return result;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export interface CursorMcpServerBuildInput {
  canopy: {
    mainUrl: string;
    uiUrl: string;
    authToken: string;
    uiAuthToken?: string;
  } | null;
  mode?: CursorCanopyServerMode;
  resolvedMcpServers: Record<string, unknown>;
  capabilities: { http?: boolean; sse?: boolean } | undefined;
  resolveExecutable: (command: string, cwd?: string) => Promise<string | null>;
}

export interface CursorMcpServerBuildResult {
  servers: McpServer[];
  warnings: string[];
  notes: string[];
}

export async function buildCursorMcpServers(
  input: CursorMcpServerBuildInput,
): Promise<CursorMcpServerBuildResult> {
  const servers: McpServer[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const http = input.capabilities?.http === true;
  const sse = input.capabilities?.sse === true;
  const reserved = cursorCanopyMcpServerNames(input.mode ?? 'default');
  const reservedNames = new Set<string>([
    cursorCanopyMcpServerNames('default').main,
    cursorCanopyMcpServerNames('app-advisor').main,
    cursorCanopyMcpServerNames('pipeline-editor').main,
    reserved.ui,
  ]);
  if (input.canopy && http) {
    const { authToken, uiAuthToken = authToken } = input.canopy;
    const bearer = (token: string): { name: string; value: string }[] => [
      { name: 'Authorization', value: `Bearer ${token}` },
    ];
    servers.push(
      {
        type: 'http',
        name: reserved.main,
        url: input.canopy.mainUrl,
        headers: bearer(authToken),
      },
      {
        type: 'http',
        name: reserved.ui,
        url: input.canopy.uiUrl,
        headers: bearer(uiAuthToken),
      },
    );
  }
  for (const [name, definition] of Object.entries(input.resolvedMcpServers)) {
    if (reservedNames.has(name))
      throw new Error(
        `MCP server "${name}" conflicts with a reserved ${BRAND.displayName} server name.`,
      );
    if (!isRecord(definition)) {
      warnings.push(
        `MCP server "${name}" has an unrecognized definition and was skipped.`,
      );
      continue;
    }
    if (definition.enabled === false) continue;
    const type = definition.type;
    if (type === 'http' || type === 'sse') {
      if (typeof definition.url !== 'string') {
        warnings.push(
          `MCP server "${name}" has an unrecognized definition and was skipped.`,
        );
        continue;
      }
      if (type === 'http' ? !http : !sse) {
        warnings.push(
          `MCP server "${name}" needs ${type === 'http' ? 'HTTP' : 'SSE'} MCP support that Cursor did not advertise and was skipped.`,
        );
        continue;
      }
      const headers = Object.entries(stringRecord(definition.headers)).map(
        ([header, value]) => ({ name: header, value }),
      );
      servers.push({ type, name, url: definition.url, headers });
      continue;
    }
    if (type === 'stdio' || typeof definition.command === 'string') {
      if (typeof definition.command !== 'string') {
        warnings.push(
          `MCP server "${name}" has an unrecognized definition and was skipped.`,
        );
        continue;
      }
      const command = await input.resolveExecutable(
        definition.command,
        typeof definition.cwd === 'string' ? definition.cwd : undefined,
      );
      if (!command) {
        warnings.push(
          definition.command.startsWith('/')
            ? `MCP server "${name}" command "${definition.command}" was not found and was skipped.`
            : definition.command.includes('/')
              ? `MCP server "${name}" command "${definition.command}" was not found relative to its own directory and was skipped.`
              : `MCP server "${name}" command "${definition.command}" was not found on PATH and was skipped.`,
        );
        continue;
      }
      const args = stringArray(definition.args);
      const env = stringRecord(definition.env);
      if (
        typeof definition.cwd === 'string' &&
        args.some((arg) => !path.isAbsolute(arg) && /^\.\.?[\\/]/.test(arg))
      )
        notes.push(
          `MCP server "${name}" runs in Cursor's working directory; its own directory "${definition.cwd}" only locates the executable.`,
        );
      const droppedArgs = Array.isArray(definition.args)
        ? definition.args.length - args.length
        : 0;
      const droppedEnv = isRecord(definition.env)
        ? Object.keys(definition.env).length - Object.keys(env).length
        : 0;
      if (droppedArgs > 0 || droppedEnv > 0) {
        const dropped = [
          droppedArgs > 0
            ? `${String(droppedArgs)} non-string ${droppedArgs === 1 ? 'argument' : 'arguments'}`
            : null,
          droppedEnv > 0
            ? `${String(droppedEnv)} non-string env ${droppedEnv === 1 ? 'value' : 'values'}`
            : null,
        ].filter((part): part is string => part !== null);
        warnings.push(`MCP server "${name}" dropped ${dropped.join(' and ')}.`);
      }
      servers.push({
        name,
        command,
        args,
        env: Object.entries(env).map(([variable, value]) => ({
          name: variable,
          value,
        })),
      });
      continue;
    }
    if (typeof type === 'string') {
      warnings.push(
        `MCP server "${name}" uses a transport Cursor cannot run and was skipped.`,
      );
      continue;
    }
    warnings.push(
      `MCP server "${name}" has an unrecognized definition and was skipped.`,
    );
  }
  return { servers, warnings, notes };
}
