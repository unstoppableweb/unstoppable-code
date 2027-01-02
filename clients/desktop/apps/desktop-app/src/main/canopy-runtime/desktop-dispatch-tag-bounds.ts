import { dispatchTagPrincipal } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { WORKER_EXECUTOR_DISPATCH_TAGS_PER_PEER_MAX } from '@canopy/core-runtime/runtime/worker-executor-receipts';

export const DESKTOP_DISPATCH_TAGS_PER_RENDERER_MAX =
  4 * WORKER_EXECUTOR_DISPATCH_TAGS_PER_PEER_MAX;

const RENDERER_TAG_PRINCIPALS: ReadonlySet<string> = new Set(
  ['main', 'app-advisor'].map((surface) =>
    dispatchTagPrincipal(`local-desktop-renderer:${surface}`),
  ),
);

export function desktopDispatchTagsForPrincipal(
  principal: string,
): number | undefined {
  return RENDERER_TAG_PRINCIPALS.has(principal)
    ? DESKTOP_DISPATCH_TAGS_PER_RENDERER_MAX
    : undefined;
}
