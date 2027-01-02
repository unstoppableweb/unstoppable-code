import type { JSX, ReactNode } from 'react';

export type ScrollableTabFrameVariant = 'underline';

const FRAME_CLASS: Record<ScrollableTabFrameVariant, string> = {
  underline: 'border-b',
};

export function ScrollableTabFrame({
  variant,
  children,
}: {
  readonly variant: ScrollableTabFrameVariant;
  readonly children: ReactNode;
}): JSX.Element {
  return <div className={FRAME_CLASS[variant]}>{children}</div>;
}
