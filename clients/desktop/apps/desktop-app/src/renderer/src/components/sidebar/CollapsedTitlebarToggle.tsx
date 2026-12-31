import { type JSX } from 'react';
import { useSidebarStore } from '@/stores/sidebarStore';
import {
  shouldReserveSidebarTrafficLightRegion,
  titlebarCornerWidthCss,
} from '../sidebar-layout';
import { localPlatform } from '@/lib/local-platform';

export function CollapsedTitlebarToggle(): JSX.Element {
  const hidden = useSidebarStore((s) => s.hidden);
  const previewSlidIn = useSidebarStore((s) => s.previewSlidIn);
  const pinHandover = !hidden && previewSlidIn;
  const platform: NodeJS.Platform = localPlatform();

  const reserveTrafficLights = shouldReserveSidebarTrafficLightRegion(platform);

  return (
    <div
      className={`sidebar-instant-interactions electron-drag shrink-0 self-stretch overflow-hidden ${
        pinHandover
          ? ''
          : 'sidebar-layout-transition transition-[width] duration-200 ease-in-out'
      }`}
      style={{
        width: hidden ? titlebarCornerWidthCss(reserveTrafficLights, true) : 0,
      }}
      data-testid="page-titlebar-spacer"
    />
  );
}
