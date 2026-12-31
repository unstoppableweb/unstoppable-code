import {
  shareInstallDefaultDescription,
  type ShareInstallEntity,
} from '@canopy/ui-app/sharing/share-install-copy';
import { hasMarkdownDescriptionText } from '@canopy/ui-shared/lib/markdown-plain-text';

export function shareLanderDescription(
  description: string | null | undefined,
  entity: ShareInstallEntity,
): string {
  return hasMarkdownDescriptionText(description)
    ? description
    : shareInstallDefaultDescription(entity);
}
