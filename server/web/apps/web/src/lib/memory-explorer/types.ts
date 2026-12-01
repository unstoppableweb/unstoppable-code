/**
 * Compatibility re-export. The browser-safe memory explorer contracts live in
 * `@canopy/protocol/settings` so the shared Memory settings UI, desktop, and
 * web read one definition.
 */
export type {
  ExplorerEvidenceType,
  ExplorerEntityType,
  ExplorerFactLiveness,
  ExplorerEntity,
  ExplorerFact,
  ExplorerRankedFact,
  ExplorerFactSource,
  ExplorerSupersessionFact,
  ExplorerFactDetail,
  ExplorerTranscriptMessage,
  ExplorerSourceTranscript,
  ExplorerIngestJobStatus,
  ExplorerIngestJob,
  ExplorerRetrievalPreviewDiagnostics,
  ExplorerRetrievalCandidate,
  ExplorerRetrievalPreview,
  ExplorerSearchLogFact,
  ExplorerSearchLogEntry,
  ExplorerGraphNode,
  ExplorerGraphEdge,
  ExplorerEntityGraph,
} from '@canopy/protocol/settings/organization-memory';
