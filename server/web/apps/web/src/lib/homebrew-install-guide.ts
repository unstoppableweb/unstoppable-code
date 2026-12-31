import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { TerminalInstall } from '@/lib/download-platforms';

export const HOMEBREW_INSTALL_GUIDE = {
  category: 'getting-started',
  slug: 'install-the-app',
  anchor: 'install-with-homebrew',
} as const;

export const HOMEBREW_INSTALL_GUIDE_PATH = `${supportArticlePath(
  HOMEBREW_INSTALL_GUIDE,
)}#${HOMEBREW_INSTALL_GUIDE.anchor}`;

export function resolveHomebrewInstall(
  brand: WebBrandRuntime,
): TerminalInstall | null {
  const cask = brand.web.marketing?.homebrewCask;
  if (cask === undefined) return null;
  return findPublishedSupportArticle(
    HOMEBREW_INSTALL_GUIDE.category,
    HOMEBREW_INSTALL_GUIDE.slug,
  ) === undefined
    ? null
    : {
        guidePath: HOMEBREW_INSTALL_GUIDE_PATH,
        command: `brew install --cask ${cask}`,
      };
}
