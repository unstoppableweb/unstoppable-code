import type { JSX, ReactNode } from 'react';

export function DiagramCenteredMessage({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      {children}
    </div>
  );
}
