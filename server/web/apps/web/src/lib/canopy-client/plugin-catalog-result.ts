/**
 * The plugins selector's catalog (CAN-1219) from a computer's
 * `editor.pluginCatalog` receipt, which carries the
 * `portal.chat.list_plugin_catalog` result shape: the computer's cached local
 * plugin inventory (collections / skills / plugins / MCP servers) as a
 * browser-safe {@link RemoteControlPluginCatalog}, so the web selector never needs
 * local filesystem access.
 */
import type {
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogCollection,
  RemoteControlPluginCatalogMcpServer,
  RemoteControlPluginCatalogPlugin,
  RemoteControlPluginCatalogSkill,
} from '@canopy/protocol/remote-control/shell';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isArray<T>(
  value: unknown,
  guard: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

function isCollectionRow(
  value: unknown,
): value is RemoteControlPluginCatalogCollection {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.description) &&
    isNumber(value.skillCount) &&
    isNumber(value.pluginCount) &&
    isNumber(value.mcpServerCount)
  );
}

function isSkillRow(value: unknown): value is RemoteControlPluginCatalogSkill {
  return (
    isRecord(value) &&
    isString(value.sourceId) &&
    isString(value.skillName) &&
    isString(value.name) &&
    isString(value.description) &&
    isString(value.source)
  );
}

function isPluginRow(
  value: unknown,
): value is RemoteControlPluginCatalogPlugin {
  return (
    isRecord(value) &&
    isString(value.marketplaceId) &&
    isString(value.pluginName) &&
    isString(value.name) &&
    isString(value.description) &&
    isString(value.marketplaceName) &&
    isBoolean(value.claudeSupported) &&
    isBoolean(value.codexSupported)
  );
}

function isMcpServerRow(
  value: unknown,
): value is RemoteControlPluginCatalogMcpServer {
  return (
    isRecord(value) &&
    isString(value.serverId) &&
    isString(value.configId) &&
    isString(value.serverName) &&
    isString(value.configName) &&
    isString(value.description) &&
    (value.transport === 'command' || value.transport === 'http')
  );
}

const EMPTY_CATALOG: RemoteControlPluginCatalog = {
  collections: [],
  skills: [],
  plugins: [],
  mcpServers: [],
};

/** A browser-safe catalog from a receipt's result; malformed lists are empty. */
export function pluginCatalogFromResult(
  result: unknown,
): RemoteControlPluginCatalog {
  if (!isRecord(result)) return EMPTY_CATALOG;
  return {
    collections: isArray(result.collections, isCollectionRow)
      ? result.collections
      : [],
    skills: isArray(result.skills, isSkillRow)
      ? result.skills.map((row) => ({
          ...row,
          harnessCompatibility: parseHarnessCompatibility(
            row.harnessCompatibility,
          ),
        }))
      : [],
    plugins: isArray(result.plugins, isPluginRow)
      ? result.plugins.map((row) => ({
          ...row,
          harnessCompatibility: parseHarnessCompatibility(
            row.harnessCompatibility,
          ),
        }))
      : [],
    mcpServers: isArray(result.mcpServers, isMcpServerRow)
      ? result.mcpServers.map((row) => ({
          ...row,
          harnessCompatibility: parseHarnessCompatibility(
            row.harnessCompatibility,
          ),
        }))
      : [],
  };
}
