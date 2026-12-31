import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedMcpServers(options) {
  const {
    userDataDir,
    servers = [],
    preserveIndexEntries = false,
  } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedMcpServers requires userDataDir');
  }
  if (!Array.isArray(servers)) {
    throw new Error('seedMcpServers requires a servers array');
  }

  const mcpDir = path.join(userDataDir, 'mcp-servers');

  const serverFilePaths = {};
  for (const server of servers) {
    const id = server?.definition?.id;
    if (!id) {
      throw new Error('seedMcpServers: each server requires definition.id');
    }
    const serverFilePath = path.join(mcpDir, `server-${id}.json`);
    writeJson(serverFilePath, { version: 1, server });
    serverFilePaths[id] = serverFilePath;
  }

  const indexFilePath = path.join(mcpDir, 'index.json');
  const seededIds = new Set(servers.map((server) => server.definition.id));
  const kept = preserveIndexEntries
    ? readIndexEntries(indexFilePath).filter(
        (entry) => !seededIds.has(entry?.id),
      )
    : [];
  const index = {
    version: 1,
    servers: [...kept, ...servers.map((server) => toIndexEntry(server))],
  };
  writeJson(indexFilePath, index);

  return { indexFilePath, serverFilePaths, index };
}

function readIndexEntries(indexFilePath) {
  if (!existsSync(indexFilePath)) return [];
  const parsed = JSON.parse(readFileSync(indexFilePath, 'utf8'));
  return parsed?.version === 1 && Array.isArray(parsed.servers)
    ? parsed.servers
    : [];
}

function toIndexEntry(server) {
  return {
    id: server.definition.id,
    name: server.definition.name,
    description: server.definition.description,
    type: server.definition.type,
    configs: (server.configs ?? []).map((config) => ({
      id: config.id,
      name: config.name,
      enabled: config.enabled,
    })),
    ...(server.definition.curated?.logoUrl
      ? { logoUrl: server.definition.curated.logoUrl }
      : {}),
    ...(server.definition.curated?.key
      ? { curatedKey: server.definition.curated.key }
      : {}),
    ...urlIndexFields(server.definition),
    updatedAt: server.definition.updatedAt,
  };
}

function urlIndexFields(definition) {
  if (definition.type !== 'http' || !definition.url) return {};
  let parsed;
  try {
    parsed = new URL(definition.url);
  } catch {
    return {};
  }
  if (!parsed.hostname) return {};
  return {
    urlHost: parsed.hostname,
    urlScheme: parsed.protocol.replace(/:$/, ''),
  };
}

export const LEGACY_MCP_OAUTH_TOKEN_FILE = 'mcp-oauth-tokens.json';

export function seedLegacyMcpOAuthTokens(options) {
  const { secureDataDir, records = [] } = options ?? {};
  if (!secureDataDir) {
    throw new Error('seedLegacyMcpOAuthTokens requires secureDataDir');
  }
  if (!Array.isArray(records)) {
    throw new Error('seedLegacyMcpOAuthTokens requires a records array');
  }
  const file = { version: 1, records: {} };
  for (const record of records) {
    if (
      typeof record?.serverId !== 'string' ||
      typeof record.configId !== 'string' ||
      typeof record.encryptedAccessTokenBase64 !== 'string' ||
      typeof record.tokenType !== 'string' ||
      typeof record.updatedAt !== 'string'
    ) {
      throw new Error(
        'seedLegacyMcpOAuthTokens: each record requires serverId, configId, encryptedAccessTokenBase64, tokenType and updatedAt',
      );
    }
    file.records[`${record.serverId}:${record.configId}`] = record;
  }
  mkdirSync(secureDataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(secureDataDir, LEGACY_MCP_OAUTH_TOKEN_FILE);
  writeFileSync(filePath, JSON.stringify(file, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return { filePath, file };
}
