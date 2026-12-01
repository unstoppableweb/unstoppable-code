/**
 * `marketplaceId` for plugins backed by `CuratedPlugin` rows. The paired
 * `pluginName` is the curated plugin's stable `key`.
 */
export const CLOUD_CURATED_PLUGIN_MARKETPLACE_ID = 'cloud-curated';

/**
 * `configId` for curated MCP servers. The cloud catalog has exactly one
 * config per curated server (`serverId` = the curated server's `key`), so a
 * single well-known config id keeps the `serverId`/`configId` selection key
 * shape without inventing per-row config identities.
 */
export const CLOUD_CURATED_MCP_CONFIG_ID = 'default';
