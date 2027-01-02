import { IN_APP_NOTIFICATION_WIDTH_PX } from '@canopy/ui-shared/lib';
import {
  BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT,
  dispatchBrowserViewBoundsInvalidated,
} from './browserViewBounds';

const CORNER_MARGIN_PX = 16;
const CORNER_REACH_PX = IN_APP_NOTIFICATION_WIDTH_PX + CORNER_MARGIN_PX;
const MAX_CLEARANCE_SHARE = 0.5;
const composers = new Set<HTMLElement>();
const pending = new WeakSet<Document>();

function schedulePublish(owner: Document): void {
  const view = owner.defaultView;
  if (!view || pending.has(owner)) return;
  pending.add(owner);
  view.requestAnimationFrame(() => {
    pending.delete(owner);
    publishComposerClearance(owner);
  });
}

export function publishComposerClearance(owner: Document): void {
  const view = owner.defaultView;
  if (!view) return;
  const clearance = { left: 0, right: 0 };
  for (const composer of composers) {
    if (composer.ownerDocument !== owner) continue;
    if (composer.getClientRects().length === 0) continue;
    const { left, right, top } = composer.getBoundingClientRect();
    const height = view.innerHeight - top;
    if (left < CORNER_REACH_PX)
      clearance.left = Math.max(clearance.left, height);
    if (right > view.innerWidth - CORNER_REACH_PX)
      clearance.right = Math.max(clearance.right, height);
  }
  const limit = view.innerHeight * MAX_CLEARANCE_SHARE;
  let changed = false;
  for (const side of ['left', 'right'] as const) {
    const name = `--composer-clearance-${side}`;
    const { style } = owner.documentElement;
    const next = `${String(Math.round(Math.min(clearance[side], limit)))}px`;
    if ((style.getPropertyValue(name) || '0px') === next) continue;
    style.setProperty(name, next);
    changed = true;
  }
  if (changed) dispatchBrowserViewBoundsInvalidated();
}

export function keepNoticesOffComposer(composer: HTMLElement): () => void {
  const owner = composer.ownerDocument;
  const update = (): void => schedulePublish(owner);
  composers.add(composer);
  const observer = new ResizeObserver(() => publishComposerClearance(owner));
  observer.observe(composer);
  if (composer.parentElement) observer.observe(composer.parentElement);
  window.addEventListener(BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT, update);
  owner.defaultView?.addEventListener('resize', update);
  return (): void => {
    composers.delete(composer);
    observer.disconnect();
    window.removeEventListener(BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT, update);
    owner.defaultView?.removeEventListener('resize', update);
    update();
  };
}
