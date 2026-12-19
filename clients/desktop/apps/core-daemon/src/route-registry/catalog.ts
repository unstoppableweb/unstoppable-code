import {
  CORE_CATALOG_COLLECTION_SHARED_OPERATIONS,
  CORE_CATALOG_COLLECTION_STORE_OPERATIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_OPERATIONS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_OPERATIONS,
  CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_OPERATIONS,
  CORE_CATALOG_PLUGIN_WRITE_OPERATIONS,
  CORE_CATALOG_SKILL_SHARED_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_CATALOG_BLUEPRINT_OPERATIONS } from '../catalog-blueprints';
import { CORE_CATALOG_MCP_CURATED_OPERATIONS } from '../catalog-mcp-curated';
import { CORE_CATALOG_CLAUDE_MODS_OPERATIONS } from '../claude-mods';
import { DAEMON_MCP_SERVER_OPERATIONS } from '../mcp-servers';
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
    ...Object.keys(CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS),
    ...CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS,
    ...CORE_CATALOG_INVOCABLE_INVENTORY_OPERATIONS,
    ...CORE_CATALOG_PACKAGE_ANALYSIS_OPERATIONS,
    ...CORE_CATALOG_CLAUDE_MODS_OPERATIONS,
    ...CORE_CATALOG_COLLECTION_STORE_OPERATIONS,
    'core.catalog.collection.duplicate',
    ...CORE_CATALOG_COLLECTION_SHARED_OPERATIONS,
    ...CORE_CATALOG_MCP_CURATED_OPERATIONS,
    // MCP account ops act under the cloud-account credential: a peer
    // whose lease lapsed is refused before any cloud call (CAN-9911).
    ...Object.keys(CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS),
    ...CORE_CATALOG_BLUEPRINT_OPERATIONS,
    ...daemonSkillShareNudges.operations,
    ...daemonSkillSuggestions.operations,
    ...CORE_CATALOG_PLUGIN_WRITE_OPERATIONS,
    ...CORE_CATALOG_PLUGIN_SHARED_OPERATIONS,
    ...CORE_CATALOG_SKILL_SHARED_OPERATIONS,
  ],
};
