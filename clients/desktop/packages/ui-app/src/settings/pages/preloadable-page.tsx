'use client';

import { lazy, type ComponentType, type JSX } from 'react';

export interface PreloadablePage<P extends object> {
  (props: P): JSX.Element;
  readonly preload: () => Promise<void>;
  readonly isLoaded: () => boolean;
}

export function preloadablePage<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): PreloadablePage<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const loadComponent = (): Promise<ComponentType<P>> => {
    pending ??= load().then(
      (module) => {
        loaded = module.default;
        return module.default;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };
  const LazyPage = lazy(() =>
    loadComponent().then((component) => ({ default: component })),
  );
  function Page(props: P): JSX.Element {
    const Loaded = loaded;
    return Loaded === null ? <LazyPage {...props} /> : <Loaded {...props} />;
  }
  return Object.assign(Page, {
    preload: (): Promise<void> => loadComponent().then(() => undefined),
    isLoaded: (): boolean => loaded !== null,
  });
}
