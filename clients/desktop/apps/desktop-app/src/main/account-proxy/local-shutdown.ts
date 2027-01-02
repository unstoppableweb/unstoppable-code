let stopLocalProxy: (() => Promise<void>) | null = null;

export function registerLocalAccountProxyShutdown(
  stop: () => Promise<void>,
): void {
  stopLocalProxy = stop;
}

export async function shutdownLocalAccountProxyAtQuit(): Promise<void> {
  await stopLocalProxy?.();
}
