import type { ResourceContextDecision } from '@canopy/execution-engine/lib/resource-context-policy';

type RefusalReason = Extract<
  ResourceContextDecision,
  { allow: false }
>['reason'];

export class BackgroundExecutionRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: RefusalReason,
    readonly transient: boolean,
  ) {
    super(message);
    this.name = 'BackgroundExecutionRefusedError';
  }
}

export function backgroundRefusalToolResult(
  error: unknown,
): { text: string; isError: true } | undefined {
  return error instanceof BackgroundExecutionRefusedError
    ? { text: error.message, isError: true }
    : undefined;
}

export async function withBackgroundRefusalAsToolError<
  Result extends { text: string; isError?: boolean },
>(
  run: () => Promise<Result>,
): Promise<Result | { text: string; isError: true }> {
  try {
    return await run();
  } catch (error) {
    const refusal = backgroundRefusalToolResult(error);
    if (refusal) return refusal;
    throw error;
  }
}
