import {
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  composeCanopyOperationEnvelopes,
  type CanopyInstructionDefinition,
  type CanopyQueryDefinition,
  type CanopyStreamDefinition,
} from '@canopy/protocol/canopy-core';
import type { ZodType } from 'zod';
import {
  WEB_CORE_HOST_DEFINITIONS,
  WEB_CORE_RELAY_DEFINITIONS,
} from '../web-core-relay-definitions';

export { CORE_PIPELINE_CLOUD_RUN_OPERATIONS } from '@canopy/protocol/canopy-core';
export { isUuid } from '@canopy/protocol/uuid';

type Definition =
  | CanopyQueryDefinition
  | CanopyInstructionDefinition
  | CanopyStreamDefinition;

export const WEB_CORE_DEFINITIONS: Readonly<Record<string, Definition>> = {
  ...WEB_CORE_RELAY_DEFINITIONS.queries,
  ...WEB_CORE_RELAY_DEFINITIONS.instructions,
  ...WEB_CORE_RELAY_DEFINITIONS.streams,
  ...WEB_CORE_HOST_DEFINITIONS.instructions,
  'worker.artifact.upload.open':
    WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS['worker.artifact.upload.open'],
  'worker.artifact.upload.write':
    WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS['worker.artifact.upload.write'],
  'worker.artifact.upload.commit':
    WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS['worker.artifact.upload.commit'],
};

const requests = new Map<string, ZodType>();

export function webCoreRequestSchema(method: string): ZodType | undefined {
  const definition = WEB_CORE_DEFINITIONS[method];
  if (definition === undefined) return undefined;
  let request = requests.get(method);
  if (request === undefined) {
    request = composeCanopyOperationEnvelopes(method, definition).request;
    requests.set(method, request);
  }
  return request;
}
