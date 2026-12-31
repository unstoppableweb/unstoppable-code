/**
 * The Copilot setup step a failure came from (CAN-7884), so an unexpected
 * failure's log line names where setup stopped without its message, which
 * may hold a path or a provider response.
 */
const COPILOT_SETUP_STEPS = [
  'runtime-install',
  'github-device-code',
  'github-approval',
  'github-account',
  'copilot-access',
  'sign-in-save',
  // The vault's setup, which probes Copilot access and saves the sign-in in
  // one call.
  'copilot-access-and-save',
] as const;

export type CopilotSetupStep = (typeof COPILOT_SETUP_STEPS)[number];

const STEP = Symbol('canopy.copilotSetupStep');

/**
 * Runs one setup step; a failure carries the step, and is otherwise unchanged.
 * The step is stored on the thrown value itself, so a value thrown again by a
 * later setup (a cached failure) keeps the step it first failed at. An abort
 * reason, which one signal shares with every operation it cancels, is never
 * marked; cancellations aren't logged.
 */
export async function atCopilotSetupStep<T>(
  step: CopilotSetupStep,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    // The innermost step wins: an outer step never relabels a failure.
    if (
      ((typeof error === 'object' && error !== null) ||
        typeof error === 'function') &&
      Reflect.get(error, 'name') !== 'AbortError' &&
      readCopilotSetupStep(error) === undefined
    ) {
      try {
        Object.defineProperty(error, STEP, {
          value: step,
          enumerable: false,
          configurable: true,
        });
      } catch {
        // A frozen value still propagates unchanged.
      }
    }
    throw error;
  }
}

export function readCopilotSetupStep(
  error: unknown,
): CopilotSetupStep | undefined {
  if (
    (typeof error !== 'object' || error === null) &&
    typeof error !== 'function'
  )
    return undefined;
  try {
    const step: unknown = Reflect.get(error, STEP);
    return COPILOT_SETUP_STEPS.find((known) => known === step);
  } catch {
    return undefined;
  }
}
