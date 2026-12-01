import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { TerminalInstall } from '@/lib/download-platforms';

/** The public Ubuntu install and troubleshooting support article (CAN-7060). */
export const UBUNTU_INSTALL_GUIDE = {
  category: 'getting-started',
  slug: 'ubuntu-install',
} as const;

/** Heading anchor that `markdown-to-jsx` derives from `## Install with one command`. */
export const ONE_COMMAND_ANCHOR = 'install-with-one-command';

/**
 * The one-command installer (CAN-5982), as the guide prints it: `install.sh`
 * on the brand's canonical marketing origin (CAN-7958).
 */
function ubuntuInstallCommand(canonicalOrigin: string): string {
  return `curl -fsSL ${canonicalOrigin}/install.sh | sh`;
}

function isUbuntuInstallGuidePublished(): boolean {
  return (
    findPublishedSupportArticle(
      UBUNTU_INSTALL_GUIDE.category,
      UBUNTU_INSTALL_GUIDE.slug,
    ) !== undefined
  );
}

/** The guide path when its support article is published, otherwise `null`. */
export function resolveUbuntuInstallGuidePath(): string | null {
  return isUbuntuInstallGuidePublished()
    ? supportArticlePath(UBUNTU_INSTALL_GUIDE)
    : null;
}

/**
 * The one-command install and its guide section, or `null` when the guide is
 * unpublished or the brand declares no canonical marketing origin.
 */
export function resolveUbuntuOneCommandInstall(
  brand: WebBrandRuntime,
): TerminalInstall | null {
  const canonicalOrigin = brand.web.marketing?.canonicalOrigin;
  return canonicalOrigin !== undefined && isUbuntuInstallGuidePublished()
    ? {
        guidePath: `${supportArticlePath(UBUNTU_INSTALL_GUIDE)}#${ONE_COMMAND_ANCHOR}`,
        command: ubuntuInstallCommand(canonicalOrigin),
      }
    : null;
}
