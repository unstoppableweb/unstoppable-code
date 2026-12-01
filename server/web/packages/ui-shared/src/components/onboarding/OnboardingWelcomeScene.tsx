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

// The window once its chunk is in and both pictures are decoded, so the step
// draws it in its first frame instead of popping it in later.
let ready: ComponentType | null = null;
let preloading: Promise<void> | null = null;

/**
 * Loads and decodes the welcome picture ahead of the step (from the moment
 * the onboarding dialog opens, the Git step included).
 */
export function preloadOnboardingWelcomeScene(): Promise<void> {
  preloading ??= load().then(async (module) => {
    await Promise.all(
      module.WELCOME_APP_WINDOW_PICTURES.map((src) => {
        // A picture that can't be decoded ahead (or a DOM without decode,
        // as in tests) still shows when drawn.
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

/**
 * The welcome step's picture: the app at work (sample projects, a finished
 * chat, its Activity), as a window laid flat in the section's lower right
 * and cut off by the dialog's edge (only the dialog clips it). The window is a picture of the real app,
 * loaded once the step shows. It is a picture: hidden from assistive
 * technology, and nothing in it can be pressed.
 */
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
      // No clip of its own: the dialog's edge crops the window, so the cut
      // stays put while the step slides in and out.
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
