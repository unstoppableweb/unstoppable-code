import {
  CanopyHostExecutionSchema,
  type CanopyHostExecution,
} from '@canopy/protocol/canopy-core';

import { canopyInvalidArgumentError } from './errors';

export function hostExecutionOption(value: unknown): {
  execution?: CanopyHostExecution;
} {
  if (value === undefined) return {};
  const parsed = CanopyHostExecutionSchema.safeParse(value);
  if (!parsed.success)
    throw canopyInvalidArgumentError('Invalid host execution.');
  return { execution: parsed.data };
}
