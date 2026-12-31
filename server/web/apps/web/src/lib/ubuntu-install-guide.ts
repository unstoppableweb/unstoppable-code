import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { TerminalInstall } from '@/lib/download-platforms';

export const UBUNTU_INSTALL_GUIDE = {
  category: 'getting-started',
  slug: 'ubuntu-install',
} as const;

export const ONE_COMMAND_ANCHOR = 'install-with-one-command';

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

export function resolveUbuntuInstallGuidePath(): string | null {
  return isUbuntuInstallGuidePublished()
    ? supportArticlePath(UBUNTU_INSTALL_GUIDE)
    : null;
}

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
