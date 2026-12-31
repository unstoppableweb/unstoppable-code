import { lazy, useState, type JSX } from 'react';

type PaletteModule<Props> = {
  default: (props: Props) => JSX.Element;
};

export function preloadablePalette<Props extends object>(
  importPalette: () => Promise<PaletteModule<Props>>,
): ((props: Props) => JSX.Element) & { preload: () => Promise<void> } {
  let ready: PaletteModule<Props>['default'] | undefined;
  let pending: Promise<PaletteModule<Props>> | undefined;
  let demanded = false;
  const load = (): Promise<PaletteModule<Props>> =>
    (pending ??= importPalette().then(
      (module) => {
        ready = module.default;
        return module;
      },
      (error: unknown) => {
        if (!demanded) pending = undefined;
        throw error;
      },
    ));
  const Demand = lazy(() => {
    demanded = true;
    return load();
  });
  function Palette(props: Props): JSX.Element {
    const [Component] = useState(() => ready ?? Demand);
    return <Component {...props} />;
  }
  async function preload(): Promise<void> {
    await Promise.allSettled([load()]);
  }
  return Object.assign(Palette, { preload });
}

function scheduleWhenIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback);
    return (): void => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(callback, 1_000);
  return (): void => window.clearTimeout(id);
}

export function schedulePalettePreload(
  preloadCommand: () => Promise<void>,
  preloadFiles: () => Promise<void>,
): () => void {
  let cancelled = false;
  let cancelIdle = scheduleWhenIdle(() => {
    if (cancelled) return;
    void preloadCommand().then(() => {
      if (cancelled) return;
      cancelIdle = scheduleWhenIdle(() => {
        if (!cancelled) void preloadFiles();
      });
    });
  });
  return (): void => {
    cancelled = true;
    cancelIdle();
  };
}
