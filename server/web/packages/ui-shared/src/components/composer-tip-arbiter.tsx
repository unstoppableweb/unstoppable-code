'use client';

import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useComposerNoticeSlot } from '../primitives/composer-notice-slot';
import type { ComposerNoticeKind } from '../primitives/composer-notice-order';

export const COMPOSER_TIP_PRIORITY = ['plan-mode', 'github-star'] as const;
export type ComposerTipKind = (typeof COMPOSER_TIP_PRIORITY)[number];

const TIP_COMPOSER_NOTICE_KIND: Record<ComposerTipKind, ComposerNoticeKind> = {
  'plan-mode': 'plan-mode-hint',
  'github-star': 'github-star',
};

interface ComposerTipArbiter {
  subscribe: (listener: () => void) => () => void;
  claim: (id: string, kind: ComposerTipKind) => () => void;
  mayShow: (id: string, kind: ComposerTipKind) => boolean;
}

function createArbiter(): ComposerTipArbiter {
  const claims = new Map<string, ComposerTipKind>();
  const listeners = new Set<() => void>();
  const notify = (): void => listeners.forEach((listener) => listener());
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    claim(id: string, kind: ComposerTipKind): () => void {
      claims.set(id, kind);
      notify();
      return () => {
        claims.delete(id);
        notify();
      };
    },
    mayShow(id: string, kind: ComposerTipKind): boolean {
      return (
        claims.has(id) &&
        !Array.from(claims.values()).some(
          (claim) =>
            COMPOSER_TIP_PRIORITY.indexOf(claim) <
            COMPOSER_TIP_PRIORITY.indexOf(kind),
        )
      );
    },
  };
}

const ComposerTipContext = createContext<ComposerTipArbiter | null>(null);

export function ComposerTipArbiterProvider({
  children,
}: {
  children: ReactNode;
}): ReactNode {
  const [arbiter] = useState(createArbiter);
  return (
    <ComposerTipContext.Provider value={arbiter}>
      {children}
    </ComposerTipContext.Provider>
  );
}

const subscribeWithoutProvider = (): (() => void) => () => undefined;

export function useComposerTipClaim(
  kind: ComposerTipKind,
  wantsToShow: boolean,
): { visible: boolean; isVisible: () => boolean } {
  const arbiter = useContext(ComposerTipContext);
  const id = useId();
  const slot = useComposerNoticeSlot(
    wantsToShow ? TIP_COMPOSER_NOTICE_KIND[kind] : null,
    { label: `composer tip ${kind}` },
  );
  const slotShown = slot === 'shown';
  useLayoutEffect(() => {
    if (wantsToShow) return arbiter?.claim(id, kind);
    return undefined;
  }, [arbiter, id, kind, wantsToShow]);
  const isVisible = useCallback(
    (): boolean =>
      wantsToShow &&
      slotShown &&
      (arbiter === null || arbiter.mayShow(id, kind)),
    [arbiter, id, kind, wantsToShow, slotShown],
  );
  const visible = useSyncExternalStore(
    arbiter?.subscribe ?? subscribeWithoutProvider,
    isVisible,
    () => wantsToShow && slotShown && arbiter === null,
  );
  return { visible, isVisible };
}
