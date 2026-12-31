import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { LoadingSpinner } from './LoadingSpinner';

export type LoadingIndicatorStyle = 'text' | 'spinner';

const LoadingIndicatorStyleContext =
  createContext<LoadingIndicatorStyle>('text');

export function LoadingIndicatorStyleProvider({
  value,
  children,
}: {
  readonly value: LoadingIndicatorStyle;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <LoadingIndicatorStyleContext.Provider value={value}>
      {children}
    </LoadingIndicatorStyleContext.Provider>
  );
}

export function useLoadingIndicatorStyle(): LoadingIndicatorStyle {
  return useContext(LoadingIndicatorStyleContext);
}

export function LoadingIndicator({
  text = 'Loading…',
}: {
  readonly text?: string;
}): JSX.Element {
  const style = useLoadingIndicatorStyle();
  if (style === 'spinner') {
    return <LoadingSpinner tone="secondary" sizePx={14} />;
  }
  return <>{text}</>;
}
