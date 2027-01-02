import { WorkerAgentTurnLaunchSchema } from '@canopy/protocol/canopy-core';

export const namesReadableOwner = (executionContext: unknown): boolean =>
  WorkerAgentTurnLaunchSchema.shape.executionContext.safeParse(
    executionContext ?? null,
  ).success;
