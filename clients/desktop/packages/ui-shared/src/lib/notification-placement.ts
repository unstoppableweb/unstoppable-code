export type InAppNotificationPlacement =
  | 'top-right'
  | 'bottom-right'
  | 'top-left'
  | 'bottom-left';

export const DEFAULT_IN_APP_NOTIFICATION_PLACEMENT: InAppNotificationPlacement =
  'bottom-right';

export interface InAppNotificationContainerOptions {
  readonly clearHeader?: boolean;
}

export const IN_APP_NOTIFICATION_WIDTH_PX = 344;

const COLUMN =
  'electron-no-drag pointer-events-none fixed z-toast flex w-[min(21.5rem,calc(100vw-2rem))] flex-col gap-2';

export function getInAppNotificationContainerClasses(
  placement: InAppNotificationPlacement,
  { clearHeader = false }: InAppNotificationContainerOptions = {},
): string {
  switch (placement) {
    case 'top-right':
      return `${COLUMN} right-4 ${clearHeader ? 'top-14' : 'top-4'}`;
    case 'bottom-left':
      return `${COLUMN} bottom-[calc(1rem+var(--composer-clearance-left,0px))] left-4`;
    case 'top-left':
      return `${COLUMN} left-4 ${clearHeader ? 'top-14' : 'top-4'}`;
    case 'bottom-right':
      return `${COLUMN} bottom-[calc(1rem+var(--composer-clearance-right,0px))] right-4`;
  }
}
