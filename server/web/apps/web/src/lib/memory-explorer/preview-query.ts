/**
 * Compatibility re-export. The preview query helpers live in
 * `@canopy/protocol/settings/memory-preview-query` so the shared Memory
 * settings UI and the preview-search route read one definition.
 */
export {
  MAX_PREVIEW_QUERY_LENGTH,
  buildPreviewQuery,
  type PreviewQueryContext,
} from '@canopy/protocol/settings/memory-preview-query';
