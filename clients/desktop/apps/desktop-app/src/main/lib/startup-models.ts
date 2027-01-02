import { untilAborted } from './until-aborted';

let loading: Promise<void> | undefined;

export function holdForStartupModels(): () => void {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  loading = held;
  return () => {
    if (loading === held) loading = undefined;
    release();
  };
}

export async function startupModelsLoaded(signal: AbortSignal): Promise<void> {
  if (loading) await untilAborted(loading, signal);
}
