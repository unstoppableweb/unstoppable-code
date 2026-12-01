import {
  shareInstallDefaultDescription,
  type ShareInstallEntity,
} from '@canopy/ui-app/sharing/share-install-copy';
import { hasMarkdownDescriptionText } from '@canopy/ui-shared/lib/markdown-plain-text';

/**
 * The description a public lander shows: the item's own, or the per-type
 * default (CAN-3710) when it was published without one, so the desktop
 * install review and the lander describe it the same way.
 */
export function shareLanderDescription(
  description: string | null | undefined,
  entity: ShareInstallEntity,
): string {
  return hasMarkdownDescriptionText(description)
    ? description
    : shareInstallDefaultDescription(entity);
}
