let availability: boolean | undefined;
let generation = 0;

export function peekCopilotRuntimeAvailability(): boolean | undefined {
  return availability;
}

export function beginCopilotAvailabilityProbe(): (available: boolean) => void {
  const epoch = ++generation;
  return (available) => {
    if (epoch === generation) availability = available;
  };
}

export function invalidateCopilotRuntimeAvailability(): void {
  generation++;
  availability = false;
}

export async function isCopilotRuntimeAvailable(options?: {
  allowPreferenceRecovery?: boolean;
}): Promise<boolean> {
  try {
    const { copilotConnectionStatus } = await import('./connection');
    const status = await copilotConnectionStatus(options);
    return (
      status.supported && status.installed && status.enabled && !!status.account
    );
  } catch {
    invalidateCopilotRuntimeAvailability();
    return false;
  }
}
