// Compatibility subpath; catalog hashing has one implementation.
export {
  computeMcpAccountConnectionRevision,
  computeMcpToolsSourceFingerprint,
  withoutLegacyMcpToolsCacheEntries,
  type ComputeMcpToolsSourceFingerprintInput,
  type FindMcpAccountConnection,
  type McpAccountConnectionLookupTarget,
  type McpToolsSourceFingerprintAccountConnection,
} from './host';
