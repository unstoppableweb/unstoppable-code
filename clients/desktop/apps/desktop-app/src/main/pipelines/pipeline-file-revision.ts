import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const PIPELINE_REVISION_MAX_BYTES = 1024 * 1024;

export function pipelineDocumentRevision(
  document: Buffer | string,
): string | undefined {
  const bytes =
    typeof document === 'string' ? Buffer.from(document, 'utf8') : document;
  if (bytes.byteLength > PIPELINE_REVISION_MAX_BYTES) return undefined;
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

export async function readPipelineFileWithRevision(
  filePath: string,
): Promise<{ text: string; revision: string | undefined }> {
  const bytes = await readFile(filePath);
  return {
    text: bytes.toString('utf8'),
    revision: pipelineDocumentRevision(bytes),
  };
}

export { PIPELINE_REVISION_CHANGED_MESSAGE } from '@canopy/desktop-shared/constants/pipeline-revision';
