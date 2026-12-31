import { join } from 'node:path';
import {
  createMcpSchemaInputClassifier,
  createOpenCodeSchemaValidator,
} from '@canopy/desktop-shared/node/opencode/schema-validation';

const workerPath = join(__dirname, 'opencode-schema-validation-worker.js');

export const validateOpenCodeMcpSchema =
  createOpenCodeSchemaValidator(workerPath);

export function createMcpToolArgumentClassifier(): ReturnType<
  typeof createMcpSchemaInputClassifier
> {
  return createMcpSchemaInputClassifier(workerPath, { lenientPatterns: true });
}
