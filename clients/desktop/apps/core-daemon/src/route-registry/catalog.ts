import {
  CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS,
  CORE_CATALOG_COLLECTION_PACKAGE_OPERATIONS,
  CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_OPERATIONS,
  CORE_CATALOG_COLLECTION_STORE_OPERATIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_OPERATIONS,
  CORE_MCP_MANAGEMENT_QUERY_DEFINITIONS,
  CORE_MCP_MANAGEMENT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_OPERATIONS,
  CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_OPERATIONS,
  CORE_CATALOG_PLUGIN_MUTATION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_WRITE_OPERATIONS,
  CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_OPERATIONS,
  CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_CATALOG_BLUEPRINT_OPERATIONS } from '../catalog-blueprints';
import { CORE_CATALOG_MCP_CURATED_OPERATIONS } from '../catalog-mcp-curated';
import { CORE_CATALOG_CLAUDE_MODS_OPERATIONS } from '../claude-mods';
import { DAEMON_MCP_SERVER_OPERATIONS } from '../mcp-servers';
import { DAEMON_MCP_PROXY_OPERATIONS } from '../mcp-proxy-port';
import { daemonSkillShareNudges } from '../skill-share-nudge';
import { daemonSkillSuggestions } from '../skill-suggestions';
import type { DaemonRouteRegistryDomain } from './types';

export const CATALOG_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.catalog.source.list',
    'core.catalog.skill.list',
    'core.catalog.skill.read',
    'core.catalog.skill.files.list',
    'core.catalog.skill.file.read',
    'core.catalog.skill.discover',
    'core.catalog.skill.publisher.list',
    'core.catalog.skill.dependencyReadiness.get',
    ...DAEMON_MCP_SERVER_OPERATIONS,
    ...Object.keys(CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS),
    ...CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS,
    ...CORE_CATALOG_INVOCABLE_INVENTORY_OPERATIONS,
    ...CORE_CATALOG_PACKAGE_ANALYSIS_OPERATIONS,
    ...CORE_CATALOG_CLAUDE_MODS_OPERATIONS,
    ...CORE_CATALOG_COLLECTION_STORE_OPERATIONS,
    'core.catalog.collection.duplicate',
    'core.catalog.entry.import',
    ...CORE_CATALOG_COLLECTION_PACKAGE_OPERATIONS,
    ...Object.keys(CORE_CATALOG_COLLECTION_RECEIPT_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_COLLECTION_RECEIPT_STREAM_DEFINITIONS),
    ...CORE_CATALOG_COLLECTION_SHARED_OPERATIONS,
    ...CORE_CATALOG_MCP_CURATED_OPERATIONS,
    // CAN-9911: the MCP proxy port and the host channel main's listener
    // answers on, only under the launching desktop peer's live lease.
    ...DAEMON_MCP_PROXY_OPERATIONS,
    // MCP account ops act under the cloud-account credential: a peer
    // whose lease lapsed is refused before any cloud call (CAN-9911).
    ...Object.keys(CORE_MCP_MANAGEMENT_QUERY_DEFINITIONS),
    ...Object.keys(CORE_MCP_MANAGEMENT_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS),
    ...CORE_CATALOG_BLUEPRINT_OPERATIONS,
    ...daemonSkillShareNudges.operations,
    ...daemonSkillSuggestions.operations,
    ...Object.keys(CORE_CATALOG_PLUGIN_MUTATION_INSTRUCTION_DEFINITIONS),
    ...CORE_CATALOG_PLUGIN_WRITE_OPERATIONS,
    ...CORE_CATALOG_PLUGIN_SHARED_OPERATIONS,
    ...CORE_CATALOG_SKILL_SHARED_OPERATIONS,
    // CAN-9911: the sole `<data>/chat-plugins` writer acts only for a
    // desktop peer whose lease is live.
    ...Object.keys(CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS),
    // CAN-9911: the sole `<data>/skills` writer instructions and the
    // skillHost peer callback channel act only under a live peer lease.
    ...Object.keys(CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS),
    // CAN-9911: core.catalog.entry.unpublish acts under cloud custody and the
    // sole `<data>/skills` writer, so it requires a live peer lease.
    'core.catalog.entry.unpublish',
  ],
};
