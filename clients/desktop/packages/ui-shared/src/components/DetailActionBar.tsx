import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export interface DetailActionBarProps {
  more?: ReactNode;
  secondary?: ReactNode;
  share?: ReactNode;
  primary?: ReactNode;
  slots?: DetailActionSlots;
  dataTestId?: string;
}

export interface DetailActionSlots {
  more: HTMLElement | null;
  secondary: HTMLElement | null;
  share: HTMLElement | null;
  primary: HTMLElement | null;
  setMore: (node: HTMLElement | null) => void;
  setSecondary: (node: HTMLElement | null) => void;
  setShare: (node: HTMLElement | null) => void;
  setPrimary: (node: HTMLElement | null) => void;
  declared: number;
  register: () => () => void;
  moreDeclared: number;
  registerMore: () => () => void;
}

export function DetailActionBar({
  more,
  secondary,
  share,
  primary,
  slots,
  dataTestId = 'detail-action-bar',
}: DetailActionBarProps): JSX.Element | null {
  const intoShell = useContext(DetailActionBarIntoShellContext);
  const shellSlots = useContext(DetailActionSlotsContext);
  if (!slots && !more && !secondary && !share && !primary) return null;
  if (!slots && intoShell && shellSlots)
    return (
      <DetailPageActions
        more={more}
        secondary={secondary}
        share={share}
        primary={primary}
      />
    );
  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-end gap-2"
      data-testid={dataTestId}
    >
      {more}
      {slots && <span ref={slots.setMore} className="contents" />}
      {secondary}
      {slots && <span ref={slots.setSecondary} className="contents" />}
      {share}
      {slots && <span ref={slots.setShare} className="contents" />}
      {primary}
      {slots && <span ref={slots.setPrimary} className="contents" />}
    </div>
  );
}

export function useDetailActionSlots(): DetailActionSlots {
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [secondary, setSecondary] = useState<HTMLElement | null>(null);
  const [share, setShare] = useState<HTMLElement | null>(null);
  const [primary, setPrimary] = useState<HTMLElement | null>(null);
  const [declared, setDeclared] = useState(0);
  const register = useCallback((): (() => void) => {
    setDeclared((count) => count + 1);
    return () => setDeclared((count) => count - 1);
  }, []);
  const [moreDeclared, setMoreDeclared] = useState(0);
  const registerMore = useCallback((): (() => void) => {
    setMoreDeclared((count) => count + 1);
    return () => setMoreDeclared((count) => count - 1);
  }, []);
  return useMemo(
    () => ({
      more,
      secondary,
      share,
      primary,
      setMore,
      setSecondary,
      setShare,
      setPrimary,
      declared,
      register,
      moreDeclared,
      registerMore,
    }),
    [
      more,
      secondary,
      share,
      primary,
      declared,
      register,
      moreDeclared,
      registerMore,
    ],
  );
}

const DetailActionSlotsContext = createContext<DetailActionSlots | null>(null);

const DetailActionBarIntoShellContext = createContext(false);

export function DetailActionBarIntoShell({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <DetailActionBarIntoShellContext.Provider value={true}>
      {children}
    </DetailActionBarIntoShellContext.Provider>
  );
}

export function DetailActionSlotsProvider({
  slots,
  children,
}: {
  slots: DetailActionSlots;
  children: ReactNode;
}): JSX.Element {
  return (
    <DetailActionSlotsContext.Provider value={slots}>
      {children}
    </DetailActionSlotsContext.Provider>
  );
}

export interface DetailPageActionsProps {
  more?: ReactNode;
  secondary?: ReactNode;
  share?: ReactNode;
  primary?: ReactNode;
}

export function DetailPageActions({
  more,
  secondary,
  share,
  primary,
}: DetailPageActionsProps): JSX.Element | null {
  const slots = useContext(DetailActionSlotsContext);
  const register = slots?.register;
  const registerMore = slots?.registerMore;
  const hasActions = Boolean(more || secondary || share || primary);
  const hasMore = Boolean(more);
  useLayoutEffect(
    () => (hasActions ? register?.() : undefined),
    [register, hasActions],
  );
  useLayoutEffect(
    () => (hasMore ? registerMore?.() : undefined),
    [registerMore, hasMore],
  );
  if (!slots) {
    return (
      <DetailActionBar
        more={more}
        secondary={secondary}
        share={share}
        primary={primary}
      />
    );
  }
  return (
    <>
      {more && slots.more && createPortal(more, slots.more)}
      {secondary && slots.secondary && createPortal(secondary, slots.secondary)}
      {share && slots.share && createPortal(share, slots.share)}
      {primary && slots.primary && createPortal(primary, slots.primary)}
    </>
  );
}

interface DetailHeaderActionsHost {
  readonly actions: ReactNode;
  readonly claimed: boolean;
  readonly claim: () => () => void;
}

const DetailHeaderActionsContext =
  createContext<DetailHeaderActionsHost | null>(null);

export function useDetailHeaderActionsHost(actions: ReactNode): {
  readonly host: DetailHeaderActionsHost;
  readonly claimed: boolean;
} {
  const [claims, setClaims] = useState(0);
  const claim = useCallback((): (() => void) => {
    setClaims((count) => count + 1);
    return () => setClaims((count) => count - 1);
  }, []);
  const claimed = claims > 0;
  const host = useMemo(
    () => ({ actions, claimed, claim }),
    [actions, claimed, claim],
  );
  return { host, claimed };
}

export function DetailHeaderActionsProvider({
  host,
  children,
}: {
  host: DetailHeaderActionsHost;
  children: ReactNode;
}): JSX.Element {
  return (
    <DetailHeaderActionsContext.Provider value={host}>
      {children}
    </DetailHeaderActionsContext.Provider>
  );
}

export function useDetailHeaderActionsClaim(): ReactNode {
  const host = useContext(DetailHeaderActionsContext);
  const claim = host?.claim;
  useLayoutEffect(() => claim?.(), [claim]);
  return host?.claimed ? host.actions : null;
}
