import * as yaml from 'js-yaml';
import type { Pipeline } from './document';

export function serializePipelineDocument(pipeline: Pipeline): string {
  const content: Pipeline = { ...pipeline };
  delete content.readonly;
  return yaml.dump({ pipeline: content }, { lineWidth: 120, noRefs: true });
}
