import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefCallback,
} from 'react';

export interface ComposerWorkDrawerLink {
  readonly queuedSlot: HTMLDivElement | null;
  readonly queuedPanelRef: RefCallback<HTMLDivElement>;
  readonly queuedEditorPanelRef: RefCallback<HTMLDivElement>;
  readonly queuedCount: number;
  readonly setQueuedCount: (count: number) => void;
  readonly queuedWaitingForBackgroundWork: boolean;
  readonly setQueuedWaitingForBackgroundWork: (waiting: boolean) => void;
}

const ComposerWorkDrawerContext = createContext<ComposerWorkDrawerLink | null>(
  null,
);

export function ComposerWorkDrawerProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const outer = useContext(ComposerWorkDrawerContext);
  return outer !== null ? (
    <>{children}</>
  ) : (
    <OwnComposerWorkDrawerLink>{children}</OwnComposerWorkDrawerLink>
  );
}

function OwnComposerWorkDrawerLink({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const [queuedSlot, setQueuedSlot] = useState<HTMLDivElement | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [queuedWaitingForBackgroundWork, setQueuedWaitingForBackgroundWork] =
    useState(false);
  const panels = useRef<
    { node: HTMLDivElement; owner: 'composer' | 'editor' }[]
  >([]);
  const registerPanel = useCallback(
    (
      node: HTMLDivElement | null,
      owner: 'composer' | 'editor',
    ): (() => void) | undefined => {
      if (node === null) return undefined;
      const selectPanel = (): void => {
        const editor = [...panels.current]
          .reverse()
          .find((panel) => panel.owner === 'editor');
        setQueuedSlot(
          editor?.node ??
            panels.current[panels.current.length - 1]?.node ??
            null,
        );
      };
      panels.current = [...panels.current, { node, owner }];
      selectPanel();
      return (): void => {
        panels.current = panels.current.filter((panel) => panel.node !== node);
        selectPanel();
      };
    },
    [],
  );
  const queuedPanelRef = useCallback(
    (node: HTMLDivElement | null): (() => void) | undefined =>
      registerPanel(node, 'composer'),
    [registerPanel],
  );
  const queuedEditorPanelRef = useCallback(
    (node: HTMLDivElement | null): (() => void) | undefined =>
      registerPanel(node, 'editor'),
    [registerPanel],
  );
  const value = useMemo(
    () => ({
      queuedSlot,
      queuedPanelRef,
      queuedEditorPanelRef,
      queuedCount,
      setQueuedCount,
      queuedWaitingForBackgroundWork,
      setQueuedWaitingForBackgroundWork,
    }),
    [
      queuedSlot,
      queuedPanelRef,
      queuedEditorPanelRef,
      queuedCount,
      queuedWaitingForBackgroundWork,
    ],
  );
  return (
    <ComposerWorkDrawerContext.Provider value={value}>
      {children}
    </ComposerWorkDrawerContext.Provider>
  );
}

export function useComposerWorkDrawerLink(): ComposerWorkDrawerLink | null {
  return useContext(ComposerWorkDrawerContext);
}
