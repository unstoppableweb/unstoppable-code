import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DisposableStore, toDisposable } from '../../lib/disposable';
import { Emitter, type Event } from '../../lib/emitter';
import { getWindow } from '../../lib/window-registry';
import type { Sash as SashInstance } from '../../panels/sash';
import {
  type IView,
  LayoutPriority,
  Orientation,
  Sizing,
  SplitView as SplitViewEngine,
} from '../../panels/splitview';

export type SplitViewOrientation = 'horizontal' | 'vertical';

export type SplitViewPanePriority = 'normal' | 'low' | 'high';

export interface SplitViewPane {
  id: string;
  content: ReactNode;
  minSize?: number;
  maxSize?: number;
  snap?: boolean;
  priority?: SplitViewPanePriority;
  size?: number;
}

export interface SplitViewProps {
  orientation: SplitViewOrientation;
  panes: SplitViewPane[];
  proportionalLayout?: boolean;
  separatorBorder?: string;
  onResizeStart?: () => void;
  onResize?: (sizes: Record<string, number>) => void;
  onResizeEnd?: (sizes: Record<string, number>) => void;
  sashAriaLabel?: string;
  className?: string;
}

const KEYBOARD_RESIZE_STEP = 10;

function toLayoutPriority(
  priority: SplitViewPanePriority | undefined,
): LayoutPriority | undefined {
  switch (priority) {
    case 'low':
      return LayoutPriority.Low;
    case 'high':
      return LayoutPriority.High;
    case 'normal':
      return LayoutPriority.Normal;
    default:
      return undefined;
  }
}

class PaneView implements IView {
  readonly element: HTMLElement;

  private readonly changeEmitter = new Emitter<number | undefined>();
  readonly onDidChange: Event<number | undefined> = this.changeEmitter.event;

  private _minimumSize: number;
  private _maximumSize: number;
  private _snap: boolean;
  private _priority: LayoutPriority | undefined;

  constructor(element: HTMLElement, pane: SplitViewPane) {
    this.element = element;
    this._minimumSize = pane.minSize ?? 0;
    this._maximumSize = pane.maxSize ?? Number.POSITIVE_INFINITY;
    this._snap = pane.snap ?? false;
    this._priority = toLayoutPriority(pane.priority);
  }

  get minimumSize(): number {
    return this._minimumSize;
  }

  get maximumSize(): number {
    return this._maximumSize;
  }

  get snap(): boolean {
    return this._snap;
  }

  get priority(): LayoutPriority | undefined {
    return this._priority;
  }

  layout(): void {}

  updateFrom(pane: SplitViewPane): void {
    const minimumSize = pane.minSize ?? 0;
    const maximumSize = pane.maxSize ?? Number.POSITIVE_INFINITY;
    const snap = pane.snap ?? false;
    const priority = toLayoutPriority(pane.priority);

    if (
      minimumSize === this._minimumSize &&
      maximumSize === this._maximumSize &&
      snap === this._snap &&
      priority === this._priority
    ) {
      return;
    }

    this._minimumSize = minimumSize;
    this._maximumSize = maximumSize;
    this._snap = snap;
    this._priority = priority;
    this.changeEmitter.fire(undefined);
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }
}

interface SashRecord {
  element: HTMLElement;
  disposables: DisposableStore;
  onKeyDown: (event: KeyboardEvent) => void;
}

interface EngineConfig {
  orientation: SplitViewOrientation;
  proportionalLayout: boolean;
}

interface LatestProps {
  orientation: SplitViewOrientation;
  panes: SplitViewPane[];
  sashAriaLabel: string;
}

interface LatestCallbacks {
  onResizeStart?: () => void;
  onResize?: (sizes: Record<string, number>) => void;
  onResizeEnd?: (sizes: Record<string, number>) => void;
}

export function SplitView({
  orientation,
  panes,
  proportionalLayout,
  separatorBorder,
  onResizeStart,
  onResize,
  onResizeEnd,
  sashAriaLabel,
  className,
}: SplitViewProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<SplitViewEngine | null>(null);
  const engineConfigRef = useRef<EngineConfig | null>(null);
  const engineDisposablesRef = useRef<DisposableStore | null>(null);
  const paneElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const paneViewsRef = useRef<Map<string, PaneView>>(new Map());
  const mountedIdsRef = useRef<string[]>([]);
  const appliedSizesRef = useRef<Map<string, number | undefined>>(new Map());
  const sashRecordsRef = useRef<Map<SashInstance, SashRecord>>(new Map());
  const hasRealSizeRef = useRef(false);
  const appliedSeparatorBorderRef = useRef<string | undefined>(undefined);

  const latestPropsRef = useRef<LatestProps>({
    orientation,
    panes,
    sashAriaLabel: sashAriaLabel ?? 'Resize panes',
  });
  latestPropsRef.current = {
    orientation,
    panes,
    sashAriaLabel: sashAriaLabel ?? 'Resize panes',
  };

  const callbacksRef = useRef<LatestCallbacks>({});
  callbacksRef.current = { onResizeStart, onResize, onResizeEnd };

  const getPaneElement = (id: string): HTMLElement => {
    const map = paneElementsRef.current;
    const existing = map.get(id);

    if (existing) {
      return existing;
    }

    const element = document.createElement('div');
    element.classList.add('canopy-split-view-pane');
    element.style.width = '100%';
    element.style.height = '100%';
    map.set(id, element);
    return element;
  };

  const collectSizes = (): Record<string, number> => {
    const engine = engineRef.current;
    const sizes: Record<string, number> = {};

    if (!engine) {
      return sizes;
    }

    mountedIdsRef.current.forEach((id, index) => {
      sizes[id] = engine.getViewSize(index);
    });
    return sizes;
  };

  const updateSashAria = (): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    const {
      orientation: currentOrientation,
      panes: currentPanes,
      sashAriaLabel: label,
    } = latestPropsRef.current;
    const stacked = currentOrientation === 'vertical';
    const sashes = engine.sashes;
    const contentSize = Math.round(engine.contentSize);

    for (let index = 0; index < sashes.length; index++) {
      const record = sashRecordsRef.current.get(sashes[index]);

      if (!record) {
        continue;
      }

      const element = record.element;
      element.setAttribute('role', 'separator');
      element.setAttribute(
        'aria-orientation',
        stacked ? 'horizontal' : 'vertical',
      );
      element.setAttribute('aria-label', label);

      const paneId = mountedIdsRef.current[index];
      const pane = currentPanes.find((candidate) => candidate.id === paneId);
      const minSize = Math.round(pane?.minSize ?? 0);
      const maxSize = pane?.maxSize;
      element.setAttribute('aria-valuemin', String(minSize));
      element.setAttribute(
        'aria-valuemax',
        String(
          typeof maxSize === 'number' && Number.isFinite(maxSize)
            ? Math.round(maxSize)
            : contentSize,
        ),
      );

      const size = engine.getViewSize(index);

      if (size >= 0) {
        element.setAttribute('aria-valuenow', String(Math.round(size)));
      }
    }
  };

  const handleSashKeyDown = (
    sash: SashInstance,
    event: KeyboardEvent,
  ): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    const index = engine.sashes.indexOf(sash);

    if (index < 0) {
      return;
    }

    const stacked = latestPropsRef.current.orientation === 'vertical';
    const decreaseKey = stacked ? 'ArrowUp' : 'ArrowLeft';
    const increaseKey = stacked ? 'ArrowDown' : 'ArrowRight';
    let delta: number;

    if (event.key === decreaseKey) {
      delta = -KEYBOARD_RESIZE_STEP;
    } else if (event.key === increaseKey) {
      delta = KEYBOARD_RESIZE_STEP;
    } else {
      return;
    }

    event.preventDefault();
    const currentSize = engine.getViewSize(index);

    if (currentSize < 0) {
      return;
    }

    engine.resizeView(index, currentSize + delta);
    updateSashAria();
    callbacksRef.current.onResizeEnd?.(collectSizes());
  };

  const syncSashRecords = (): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    const records = sashRecordsRef.current;
    const currentSashes = new Set<SashInstance>(engine.sashes);

    for (const [sash, record] of records) {
      if (!currentSashes.has(sash)) {
        record.element.removeEventListener('keydown', record.onKeyDown);
        record.disposables.dispose();
        records.delete(sash);
      }
    }

    const sashContainer = engine.el.querySelector(':scope > .sash-container');

    if (!(sashContainer instanceof HTMLElement)) {
      return;
    }

    const claimedElements = new Set<HTMLElement>();

    for (const record of records.values()) {
      claimedElements.add(record.element);
    }

    const unclaimedElements: HTMLElement[] = [];

    for (const child of Array.from(sashContainer.children)) {
      if (
        child instanceof HTMLElement &&
        child.classList.contains('canopy-sash') &&
        !claimedElements.has(child)
      ) {
        unclaimedElements.push(child);
      }
    }

    const newSashes = engine.sashes.filter((sash) => !records.has(sash));
    const pairCount = Math.min(newSashes.length, unclaimedElements.length);

    for (let i = 0; i < pairCount; i++) {
      const sash = newSashes[i];
      const element = unclaimedElements[i];
      const disposables = new DisposableStore();

      disposables.add(
        sash.onDidStart(() => {
          callbacksRef.current.onResizeStart?.();
        }),
      );
      disposables.add(
        sash.onDidChange(() => {
          updateSashAria();
          callbacksRef.current.onResize?.(collectSizes());
        }),
      );

      const onKeyDown = (event: KeyboardEvent): void => {
        handleSashKeyDown(sash, event);
      };

      element.addEventListener('keydown', onKeyDown);
      element.tabIndex = 0;
      records.set(sash, { element, disposables, onKeyDown });
    }
  };

  const measureHost = (): number => {
    const host = hostRef.current;

    if (!host) {
      return 0;
    }

    return latestPropsRef.current.orientation === 'vertical'
      ? host.clientHeight
      : host.clientWidth;
  };

  const applyInitialSizes = (): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    const currentPanes = latestPropsRef.current.panes;
    let hasExplicitSize = false;

    mountedIdsRef.current.forEach((id, index) => {
      const pane = currentPanes.find((candidate) => candidate.id === id);

      if (pane && typeof pane.size === 'number') {
        hasExplicitSize = true;
        engine.resizeView(index, pane.size);
      }
    });

    if (!hasExplicitSize && engine.length > 0) {
      engine.distributeViewSizes();
    }
  };

  const handleMeasured = (size: number): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    engine.layout(Math.max(0, Math.round(size)));

    if (!hasRealSizeRef.current && size > 0) {
      hasRealSizeRef.current = true;
      applyInitialSizes();
    }

    updateSashAria();
  };

  const teardownEngine = (): void => {
    for (const record of sashRecordsRef.current.values()) {
      record.element.removeEventListener('keydown', record.onKeyDown);
      record.disposables.dispose();
    }

    sashRecordsRef.current.clear();
    engineDisposablesRef.current?.dispose();
    engineDisposablesRef.current = null;
    engineRef.current = null;
    engineConfigRef.current = null;
    mountedIdsRef.current = [];
    appliedSizesRef.current.clear();
    appliedSeparatorBorderRef.current = undefined;
    hasRealSizeRef.current = false;
  };

  const ensureEngine = (): void => {
    const host = hostRef.current;

    if (!host) {
      return;
    }

    const desiredConfig: EngineConfig = {
      orientation: latestPropsRef.current.orientation,
      proportionalLayout: proportionalLayout ?? true,
    };
    const currentConfig = engineConfigRef.current;

    if (
      engineRef.current &&
      currentConfig &&
      currentConfig.orientation === desiredConfig.orientation &&
      currentConfig.proportionalLayout === desiredConfig.proportionalLayout
    ) {
      return;
    }

    teardownEngine();

    const engine = new SplitViewEngine(host, {
      orientation:
        desiredConfig.orientation === 'vertical'
          ? Orientation.VERTICAL
          : Orientation.HORIZONTAL,
      proportionalLayout: desiredConfig.proportionalLayout,
    });
    engineRef.current = engine;
    engineConfigRef.current = desiredConfig;

    const store = new DisposableStore();
    engineDisposablesRef.current = store;
    store.add(
      toDisposable(() => {
        engine.dispose();
        engine.el.remove();
      }),
    );
    store.add(
      engine.onDidSashChange(() => {
        updateSashAria();
        callbacksRef.current.onResizeEnd?.(collectSizes());
      }),
    );
    store.add(
      engine.onDidSashReset(() => {
        engine.distributeViewSizes();
        updateSashAria();
        callbacksRef.current.onResizeEnd?.(collectSizes());
      }),
    );

    const hostWindow = getWindow(host);

    if (typeof hostWindow.ResizeObserver !== 'undefined') {
      const observer = new hostWindow.ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        const measured = rect
          ? latestPropsRef.current.orientation === 'vertical'
            ? rect.height
            : rect.width
          : measureHost();
        handleMeasured(measured);
      });
      observer.observe(host);
      store.add(toDisposable(() => observer.disconnect()));
    }

    const initialSize = measureHost();

    if (initialSize > 0) {
      hasRealSizeRef.current = true;
      engine.layout(initialSize);
    }
  };

  const syncSeparatorBorder = (): void => {
    const engine = engineRef.current;

    if (!engine || appliedSeparatorBorderRef.current === separatorBorder) {
      return;
    }

    appliedSeparatorBorderRef.current = separatorBorder;
    engine.style({ separatorBorder });
  };

  const syncPanes = (): void => {
    const engine = engineRef.current;

    if (!engine) {
      return;
    }

    const mounted = mountedIdsRef.current;
    const desired = latestPropsRef.current.panes;
    const desiredIds = new Set(desired.map((pane) => pane.id));

    for (let index = mounted.length - 1; index >= 0; index--) {
      const id = mounted[index];

      if (desiredIds.has(id)) {
        continue;
      }

      engine.removeView(
        index,
        engine.length > 1 ? Sizing.Distribute : undefined,
      );
      mounted.splice(index, 1);
      paneViewsRef.current.get(id)?.dispose();
      paneViewsRef.current.delete(id);
      paneElementsRef.current.delete(id);
      appliedSizesRef.current.delete(id);
      syncSashRecords();
    }

    for (let target = 0; target < desired.length; target++) {
      const pane = desired[target];
      const currentIndex = mounted.indexOf(pane.id);

      if (currentIndex === target) {
        continue;
      }

      if (currentIndex >= 0) {
        const size = engine.getViewSize(currentIndex);
        engine.removeView(currentIndex);
        mounted.splice(currentIndex, 1);
        syncSashRecords();

        const view = paneViewsRef.current.get(pane.id);

        if (view) {
          engine.addView(view, size >= 0 ? size : Sizing.Distribute, target);
          mounted.splice(target, 0, pane.id);
          syncSashRecords();
        }
      } else {
        const view = new PaneView(getPaneElement(pane.id), pane);
        paneViewsRef.current.set(pane.id, view);
        const sizing =
          typeof pane.size === 'number' && hasRealSizeRef.current
            ? pane.size
            : Sizing.Distribute;
        engine.addView(view, sizing, target);
        mounted.splice(target, 0, pane.id);
        appliedSizesRef.current.set(pane.id, pane.size);
        syncSashRecords();
      }
    }

    for (let index = 0; index < desired.length; index++) {
      const pane = desired[index];
      paneViewsRef.current.get(pane.id)?.updateFrom(pane);

      const appliedSize = appliedSizesRef.current.get(pane.id);

      if (pane.size !== appliedSize) {
        appliedSizesRef.current.set(pane.id, pane.size);

        if (typeof pane.size === 'number' && hasRealSizeRef.current) {
          engine.resizeView(index, pane.size);
        }
      }
    }
  };

  useLayoutEffect(() => {
    ensureEngine();
    syncPanes();
    syncSeparatorBorder();
    updateSashAria();
  });

  useLayoutEffect(() => {
    return (): void => {
      teardownEngine();

      for (const view of paneViewsRef.current.values()) {
        view.dispose();
      }

      paneViewsRef.current.clear();
      paneElementsRef.current.clear();
    };
  }, []);

  const paneContent =
    typeof document === 'undefined'
      ? null
      : panes.map((pane) =>
          createPortal(pane.content, getPaneElement(pane.id), pane.id),
        );

  return (
    <div
      ref={hostRef}
      className={
        className
          ? `canopy-split-view-host ${className}`
          : 'canopy-split-view-host'
      }
    >
      {paneContent}
    </div>
  );
}
