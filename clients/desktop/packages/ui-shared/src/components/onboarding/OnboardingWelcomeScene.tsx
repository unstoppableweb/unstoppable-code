import {
  lazy,
  Suspense,
  useEffect,
  useState,
  type ComponentType,
  type JSX,
} from 'react';

const load = (): Promise<{
  default: ComponentType;
  WELCOME_APP_WINDOW_PICTURES: readonly string[];
}> => import('./OnboardingWelcomeAppWindow');
const LazyAppWindow = lazy(load);

let ready: ComponentType | null = null;
let preloading: Promise<void> | null = null;

export function preloadOnboardingWelcomeScene(): Promise<void> {
  preloading ??= load().then(async (module) => {
    await Promise.all(
      module.WELCOME_APP_WINDOW_PICTURES.map((src) => {
        if (typeof Image !== 'function') return Promise.resolve();
        const image = new Image();
        image.src = src;
        if (typeof image.decode !== 'function') return Promise.resolve();
        return image.decode().catch(() => undefined);
      }),
    );
    ready = module.default;
  });
  return preloading;
}

export function OnboardingWelcomeScene(): JSX.Element {
  const [AppWindow, setAppWindow] = useState<ComponentType | null>(() => ready);
  useEffect(() => {
    if (AppWindow !== null) return undefined;
    let live = true;
    void preloadOnboardingWelcomeScene().then(() => {
      if (live) setAppWindow(() => ready);
    });
    return (): void => {
      live = false;
    };
  }, [AppWindow]);
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none relative size-full select-none"
    >
      {AppWindow !== null ? (
        <AppWindow />
      ) : (
        <Suspense fallback={null}>
          <LazyAppWindow />
        </Suspense>
      )}
    </div>
  );
}
