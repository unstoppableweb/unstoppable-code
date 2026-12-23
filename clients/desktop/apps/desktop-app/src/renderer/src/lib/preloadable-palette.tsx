import { isRendererSchemeUrl } from '@canopy/desktop-shared/lib/renderer-scheme';
import {
  Component,
  Suspense,
  lazy,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type LazyExoticComponent,
  type ReactNode,
} from 'react';

type PaletteComponent<Props> = (props: Props) => JSX.Element;

type PaletteModule<Props> = { default: PaletteComponent<Props> };

type PaletteAttempt<Props> = {
  number: 0 | 1;
  promise: Promise<PaletteModule<Props>>;
  component: LazyExoticComponent<PaletteComponent<Props>>;
};

type PaletteLoad<Props> =
  | { phase: 'idle' }
  | { phase: 'loading' | 'retrying' | 'failed'; attempt: PaletteAttempt<Props> }
  | { phase: 'loaded'; component: PaletteComponent<Props> };

class PaletteImportError extends Error {
  constructor(cause: unknown) {
    super('Palette chunk import failed');
    Object.defineProperty(this, 'cause', {
      configurable: true,
      value: cause,
      writable: true,
    });
  }
}

class PaletteLoadBoundary extends Component<
  { onClose: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(error: unknown): { failed: true } {
    if (!(error instanceof PaletteImportError)) throw error;
    return { failed: true };
  }

  override componentDidCatch(): void {
    this.props.onClose();
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export function preloadablePalette<Props extends { onClose: () => void }>(
  importPalette: () => Promise<PaletteModule<Props>>,
  retryImport: () => Promise<PaletteModule<Props>>,
  contentKey?: (props: Props) => string,
): ((props: Props) => JSX.Element | null) & { preload: () => Promise<void> } {
  let load: PaletteLoad<Props> = { phase: 'idle' };

  function start(number: 0 | 1): PaletteAttempt<Props> {
    const importer = number === 0 ? importPalette : retryImport;
    // Publish the attempt before the importer can settle, even if it throws.
    const promise = Promise.resolve()
      .then(importer)
      .then(
        (module) => {
          load = { phase: 'loaded', component: module.default };
          return module;
        },
        (error: unknown) => {
          load = { phase: 'failed', attempt };
          const failure = new PaletteImportError(error);
          // Idle failures settle quietly. A mounted palette throws to its boundary.
          return {
            default: function FailedPalette(): never {
              throw failure;
            },
          };
        },
      );
    const attempt: PaletteAttempt<Props> = {
      number,
      promise,
      // React can replay this initializer. Its attempt never changes.
      component: lazy(() => promise),
    };
    load = { phase: number === 0 ? 'loading' : 'retrying', attempt };
    return attempt;
  }

  function Palette(props: Props): JSX.Element | null {
    const { onClose } = props;
    const [Content, setContent] = useState<
      | PaletteComponent<Props>
      | LazyExoticComponent<PaletteComponent<Props>>
      | null
    >(() => (load.phase === 'loaded' ? load.component : null));
    const opened = useRef(false);

    useLayoutEffect(() => {
      if (opened.current || Content !== null) return;
      opened.current = true;
      switch (load.phase) {
        case 'loaded': {
          const Loaded = load.component;
          setContent(() => Loaded);
          break;
        }
        case 'failed': {
          if (load.attempt.number === 1) {
            onClose();
            break;
          }
          const retry = start(1);
          setContent(() => retry.component);
          break;
        }
        case 'loading':
        case 'retrying': {
          const pending = load.attempt;
          setContent(() => pending.component);
          break;
        }
        case 'idle': {
          const initial = start(0);
          setContent(() => initial.component);
          break;
        }
      }
    }, [Content, onClose]);

    if (Content === null) return null;
    return (
      <PaletteLoadBoundary onClose={onClose}>
        <Suspense fallback={null}>
          <Content key={contentKey?.(props)} {...props} />
        </Suspense>
      </PaletteLoadBoundary>
    );
  }

  async function preload(): Promise<void> {
    // An unreadable speculative chunk would trip the origin-wide fail-safe.
    if (isRendererSchemeUrl(window.location.href)) return;
    if (load.phase === 'idle') {
      await start(0).promise;
    } else if (load.phase === 'loading') {
      await load.attempt.promise;
    }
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
