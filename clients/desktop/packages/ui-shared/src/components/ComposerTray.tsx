'use client';

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

interface ComposerTrayState {
  readonly target: HTMLElement | null;
  readonly wanted: boolean;
  readonly register: (slot: HTMLElement) => void;
  readonly unregister: (slot: HTMLElement) => void;
  readonly want: () => () => void;
}

const ComposerTrayContext = createContext<ComposerTrayState | null>(null);
const ComposerTrayHostContext = createContext(false);

function documentOrder(a: HTMLElement, b: HTMLElement): number {
  if (a === b) return 0;
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
    ? -1
    : 1;
}

export function ComposerTrayProvider({
  enabled = true,
  children,
}: {
  readonly enabled?: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const enclosing = useContext(ComposerTrayContext);
  const [slots, setSlots] = useState<readonly HTMLElement[]>([]);
  const [wanters, setWanters] = useState(0);
  const register = useCallback((slot: HTMLElement): void => {
    setSlots((current) =>
      current.includes(slot) ? current : [...current, slot].sort(documentOrder),
    );
  }, []);
  const unregister = useCallback((slot: HTMLElement): void => {
    setSlots((current) =>
      current.includes(slot)
        ? current.filter((candidate) => candidate !== slot)
        : current,
    );
  }, []);
  const want = useCallback((): (() => void) => {
    setWanters((count) => count + 1);
    return (): void => setWanters((count) => count - 1);
  }, []);
  const own = useMemo(
    (): ComposerTrayState => ({
      target: slots[0] ?? null,
      wanted: wanters > 0,
      register,
      unregister,
      want,
    }),
    [slots, wanters, register, unregister, want],
  );
  return (
    <ComposerTrayContext.Provider value={enabled ? own : enclosing}>
      {children}
    </ComposerTrayContext.Provider>
  );
}

export function ComposerTrayHost({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ComposerTrayHostContext.Provider value={active}>
      {children}
    </ComposerTrayHostContext.Provider>
  );
}

export function ComposerTraySlot(): JSX.Element | null {
  const tray = useContext(ComposerTrayContext);
  const hosting = useContext(ComposerTrayHostContext);
  const register = tray?.register;
  const unregister = tray?.unregister;
  const mounted = useRef<HTMLElement | null>(null);
  const ref = useCallback(
    (node: HTMLDivElement | null): void => {
      if (node) {
        mounted.current = node;
        register?.(node);
        return;
      }
      const previous = mounted.current;
      mounted.current = null;
      if (previous) unregister?.(previous);
    },
    [register, unregister],
  );
  if (!tray || !hosting || !tray.wanted) return null;
  return <div ref={ref} className="contents" data-composer-tray-slot="" />;
}

export function ComposerTray({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const tray = useContext(ComposerTrayContext);
  const want = tray?.want;
  useLayoutEffect(() => want?.(), [want]);
  const target = tray?.target;
  return target ? createPortal(children, target) : <>{children}</>;
}

export function ComposerTrayBoundary({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ComposerTrayHostContext.Provider value={false}>
      {children}
    </ComposerTrayHostContext.Provider>
  );
}
