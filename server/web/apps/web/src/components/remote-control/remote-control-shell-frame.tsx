'use client';

import type { CSSProperties, ReactNode, RefObject } from 'react';
import { COMPOSER_HERO_APP_FRAME_CLASSNAME } from './composer-hero-layout';

const PANEL_WIDTHS: CSSProperties & Record<`--${string}`, string> = {
  '--activity-panel-width': '28%',
  '--standalone-workspace-panel-width': '25%',
};

export function RemoteControlShellFrame({
  compact,
  layoutRef,
  header,
  banner,
  topBar,
  center,
  sidePanel,
  drawer,
}: {
  readonly compact: boolean;
  readonly layoutRef: RefObject<HTMLDivElement | null>;
  readonly header: ReactNode;
  readonly banner: ReactNode;
  readonly topBar: ReactNode;
  readonly center: ReactNode;
  readonly sidePanel: ReactNode;
  readonly drawer: ReactNode;
}): ReactNode {
  const pane = 'flex min-h-0 min-w-0 flex-1 flex-col';
  const frame = header ? pane : 'contents';
  return (
    <div className={compact ? COMPOSER_HERO_APP_FRAME_CLASSNAME : frame}>
      {header}
      {banner}
      <div
        ref={layoutRef}
        className={
          compact
            ? 'contents'
            : 'relative flex min-h-0 flex-1 flex-col lg:flex-row'
        }
        style={compact ? undefined : PANEL_WIDTHS}
      >
        <div className={compact ? 'contents' : pane}>
          {topBar}
          <div className={compact ? 'contents' : `${pane} lg:flex-row`}>
            {center}
            {sidePanel}
          </div>
        </div>
      </div>
      {drawer}
    </div>
  );
}
