import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type JSX,
  type ReactNode,
} from 'react';
import {
  DEFAULT_CHAT_DETAIL,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';

const ChatAppNameContext = createContext<string | undefined>(undefined);

export function ChatAppNameProvider({
  value,
  children,
}: {
  readonly value: string | undefined;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ChatAppNameContext.Provider value={value}>
      {children}
    </ChatAppNameContext.Provider>
  );
}

export function useChatAppName(): string | undefined {
  return useContext(ChatAppNameContext);
}

const ChatDetailContext = createContext<ChatDetail>(DEFAULT_CHAT_DETAIL);

export function ChatDetailProvider({
  value,
  children,
}: {
  readonly value: ChatDetail;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ChatDetailContext.Provider value={value}>
      {children}
    </ChatDetailContext.Provider>
  );
}

export function useChatDetail(): ChatDetail {
  return useContext(ChatDetailContext);
}

export function useTurnCollapse(
  complete: boolean,
): readonly [boolean, Dispatch<SetStateAction<boolean>>] {
  const [collapsed, setCollapsed] = useState(complete);
  const wasComplete = useRef(complete);
  useEffect(() => {
    if (!wasComplete.current && complete) {
      setCollapsed(true);
    }
    wasComplete.current = complete;
  }, [complete]);
  return [collapsed, setCollapsed];
}

export function useGroupToolCalls(): boolean {
  return useChatDetail() !== 'detailed';
}

const StepBadgeLineContext = createContext(false);

export function StepBadgeLine({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <StepBadgeLineContext.Provider value>
      {children}
    </StepBadgeLineContext.Provider>
  );
}

export function useStepBadges(): boolean {
  return false;
}

export const CLEAN_ICON_BUTTON_VARIANT = 'ghost';

export type StepTense =
  | 'done'
  | 'running'
  | 'failed'
  | 'blocked'
  | 'interrupted'
  | 'waiting';

const StepTenseContext = createContext<StepTense | null>(null);

export function StepTenseProvider({
  value,
  children,
}: {
  readonly value: StepTense;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <StepTenseContext.Provider value={value}>
      {children}
    </StepTenseContext.Provider>
  );
}

export function useStepTense(): StepTense | null {
  return useContext(StepTenseContext);
}
