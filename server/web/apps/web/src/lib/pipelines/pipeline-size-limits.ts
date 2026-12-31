const MIB = 1024 * 1024;

export const MAX_PIPELINE_SIZE_BYTES = 10 * MIB;

export const MAX_PIPELINE_REQUEST_BODY_BYTES =
  2 * MAX_PIPELINE_SIZE_BYTES + MIB;

export const MAX_PROXY_REQUEST_BODY_BYTES =
  MAX_PIPELINE_REQUEST_BODY_BYTES + MIB;

function formatMegabytes(bytes: number): string {
  return `${String(bytes / MIB)}MB`;
}

function formatOversizedMegabytes(bytes: number): string {
  const tenths = Math.max(
    Math.round((bytes / MIB) * 10),
    Math.floor((MAX_PIPELINE_SIZE_BYTES / MIB) * 10) + 1,
  );
  return `${(tenths / 10).toFixed(1)}MB`;
}

export function pipelineTooLargeMessage(sizeBytes: number): string {
  const limit = formatMegabytes(MAX_PIPELINE_SIZE_BYTES);
  return `This workflow is ${formatOversizedMegabytes(sizeBytes)}, over the ${limit} limit. Reduce it to ${limit} or smaller.`;
}

export function pipelineRequestTooLargeMessage(): string {
  const limit = formatMegabytes(MAX_PIPELINE_SIZE_BYTES);
  return `This workflow is over the ${limit} limit. Reduce it to ${limit} or smaller.`;
}

export const PUBLIC_PIPELINE_PREVIEW_CHARS = MIB;

export function pipelinePreviewNote(totalBytes: number): string {
  return `# Showing the start of this ${(Math.ceil((totalBytes / MIB) * 10) / 10).toFixed(1)}MB workflow.`;
}
