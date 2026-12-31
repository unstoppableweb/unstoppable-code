import type { JSX, ReactNode } from 'react';
import { ComposerDrawerSection } from '@canopy/ui-shared/components';

interface HomeComposerContextRowProps {
  visible: boolean;
  children: ReactNode;
}

const SINGLE_LINE_ROW_CLASS_NAME =
  "flex flex-nowrap min-w-0 items-center gap-0 *:shrink-0 [&>[data-testid='home-workspace-picker']]:min-w-0 [&>[data-testid='home-workspace-picker']]:max-w-52 [&>[data-testid='home-workspace-picker']]:shrink [&_[data-testid='home-workspace-select']]:max-w-full";

export function HomeComposerContextRow({
  visible,
  children,
}: HomeComposerContextRowProps): JSX.Element | null {
  if (!visible) return null;

  return (
    <ComposerDrawerSection>
      <div
        data-testid="home-composer-context"
        className={SINGLE_LINE_ROW_CLASS_NAME}
      >
        {children}
      </div>
    </ComposerDrawerSection>
  );
}
