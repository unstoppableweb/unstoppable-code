import {
  APP_ADVISOR_FLOATING_DEFAULT_SIZE,
  type AppAdvisorDockOnlyCloseOutcome,
  type AppAdvisorFloatingSize,
  type AppAdvisorWindowLayout,
  type AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';
import type {
  AppAdvisorFloatingShowResult,
  AppAdvisorViewPlacement,
} from './advisor-host';

export const APP_ADVISOR_FLOATING_MARGIN = 16;

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function resolveAppAdvisorWindowLayout({
  requested,
  current,
  visible,
  earlyAccess,
}: {
  readonly requested: AppAdvisorWindowLayout | undefined;
  readonly current: AppAdvisorWindowLayout;
  readonly visible: boolean;
  readonly earlyAccess: boolean;
}): AppAdvisorWindowLayout {
  if (!earlyAccess) return 'full';
  if (requested) return requested;
  return visible ? current : 'floating';
}

export function appAdvisorRequestedLayout(
  request: AppAdvisorWindowOpenRequest | undefined,
  {
    archivedChat = false,
    docked = false,
  }: { readonly archivedChat?: boolean; readonly docked?: boolean } = {},
): AppAdvisorWindowLayout | undefined {
  if (archivedChat || request?.archivedContainer || request?.archivedOverview)
    return request?.layout === 'docked' || (docked && !request?.layout)
      ? 'docked'
      : 'full';
  return request?.layout;
}

export function shouldRemakeAppAdvisorWindow({
  hostsView,
  earlyAccess,
  visible,
  unsentDraft,
}: {
  readonly hostsView: boolean;
  readonly earlyAccess: boolean;
  readonly visible: boolean;
  readonly unsentDraft: boolean;
}): boolean {
  return hostsView !== earlyAccess && !visible && !unsentDraft;
}

export function floatingAppAdvisorBounds(
  content: { readonly width: number; readonly height: number },
  zoom: number,
  size: AppAdvisorFloatingSize = APP_ADVISOR_FLOATING_DEFAULT_SIZE,
): Rect {
  const margin = Math.round(APP_ADVISOR_FLOATING_MARGIN * zoom);
  const width = Math.max(
    0,
    Math.min(Math.round(size.width * zoom), content.width - 2 * margin),
  );
  const height = Math.max(
    0,
    Math.min(Math.round(size.height * zoom), content.height - 2 * margin),
  );
  return {
    x: content.width - width - margin,
    y: content.height - height - margin,
    width,
    height,
  };
}

export function appAdvisorPaintProbe({
  layout,
  size,
  zoom,
  waitMs,
}: {
  readonly layout: AppAdvisorWindowLayout;
  readonly size: { readonly width: number; readonly height: number };
  readonly zoom: number;
  readonly waitMs: number;
}): string {
  const floating = String(layout === 'floating');
  return `new Promise((resolve) => {
  const matches = () =>
    document.body !== null &&
    document.body.hasAttribute('data-app-advisor-floating') === ${floating} &&
    Math.abs(window.innerWidth * ${String(zoom)} - ${String(size.width)}) <= 2 &&
    Math.abs(window.innerHeight * ${String(zoom)} - ${String(size.height)}) <= 2;
  const deadline = performance.now() + ${String(waitMs)};
  const check = () => {
    if (matches()) {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    } else if (performance.now() > deadline) {
      resolve(false);
    } else {
      requestAnimationFrame(check);
    }
  };
  check();
})`;
}

export function appAdvisorCloseLeavesBubble({
  options,
  floating,
}: {
  readonly options: unknown;
  readonly floating: boolean;
}): boolean {
  return (
    floating &&
    typeof options === 'object' &&
    options !== null &&
    'minimize' in options &&
    options.minimize === true
  );
}

export function appAdvisorDockOnlyCloseRefusal({
  options,
  placement,
}: {
  readonly options: unknown;
  readonly placement: AppAdvisorWindowLayout | 'hidden';
}): Exclude<AppAdvisorDockOnlyCloseOutcome, 'closed'> | null {
  if (!isAppAdvisorDockOnlyClose(options) || placement === 'docked') {
    return null;
  }
  return placement === 'hidden' ? 'already_hidden' : 'refused';
}

export function isAppAdvisorDockOnlyClose(options: unknown): boolean {
  return (
    typeof options === 'object' &&
    options !== null &&
    'onlyIfDocked' in options &&
    options.onlyIfDocked === true
  );
}

function appAdvisorLayoutAfterFloatingShow(
  result: AppAdvisorFloatingShowResult,
): AppAdvisorWindowLayout | 'superseded' {
  if (result === 'shown') return 'floating';
  if (result === 'superseded') return 'superseded';
  return 'full';
}

interface AppAdvisorLayoutHost {
  readonly placement: AppAdvisorViewPlacement;
  readonly painting: boolean;
  showDocked(): boolean;
  showFloating(
    stillWanted: () => boolean,
  ): Promise<AppAdvisorFloatingShowResult>;
  showFull(): void;
}

export async function placeAppAdvisorView(
  host: AppAdvisorLayoutHost,
  layout: AppAdvisorWindowLayout,
  options: {
    readonly hideFullWindow: () => Promise<void>;
    readonly stillWanted: () => boolean;
  },
): Promise<AppAdvisorWindowLayout | 'superseded'> {
  const replaced = (): boolean => !options.stillWanted();
  if (replaced()) return 'superseded';
  if (layout === 'floating' || layout === 'docked') {
    if (host.placement === layout && !host.painting) return layout;
    await options.hideFullWindow();
    if (replaced()) return 'superseded';
    if (layout === 'docked') {
      if (host.showDocked()) return 'docked';
    } else {
      const shown = appAdvisorLayoutAfterFloatingShow(
        await host.showFloating(options.stillWanted),
      );
      if (shown !== 'full') return shown;
    }
  }
  if (replaced()) return 'superseded';
  host.showFull();
  return 'full';
}
