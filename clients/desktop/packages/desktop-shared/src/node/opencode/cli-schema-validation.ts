import { join } from 'node:path';
import {
  createMcpSchemaInputClassifier,
  createOpenCodeSchemaValidator,
  type McpSchemaInputClassifier,
  type OpenCodeSchemaValidator,
} from './schema-validation';

declare const __CANOPY_OPENCODE_SCHEMA_WORKER_SOURCE__: string | undefined;

function workerSource(): string {
  if (typeof __CANOPY_OPENCODE_SCHEMA_WORKER_SOURCE__ !== 'undefined')
    return __CANOPY_OPENCODE_SCHEMA_WORKER_SOURCE__;
  const loader = require.resolve('tsx/cjs');
  const entry = join(__dirname, 'schema-validation-worker.ts');
  return `require(${JSON.stringify(loader)});require(${JSON.stringify(entry)});`;
}

export function createCliOpenCodeSchemaValidator(): OpenCodeSchemaValidator {
  return createOpenCodeSchemaValidator(workerSource(), { eval: true });
}

export function createCliMcpToolArgumentClassifier(): McpSchemaInputClassifier {
  return createMcpSchemaInputClassifier(
    workerSource(),
    { lenientPatterns: true },
    { eval: true },
  );
}
