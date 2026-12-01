import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { TerminalInstall } from '@/lib/download-platforms';

/**
 * The public Homebrew install guide: the "Install with Homebrew" section of
 * the Install the desktop app support article (CAN-5979). The cask is
 * published by `.github/workflows/publish-homebrew-cask.yml`.
 */
export const HOMEBREW_INSTALL_GUIDE = {
  category: 'getting-started',
  slug: 'install-the-app',
  /** Heading anchor that `markdown-to-jsx` derives from `## Install with Homebrew`. */
  anchor: 'install-with-homebrew',
} as const;

export const HOMEBREW_INSTALL_GUIDE_PATH = `${supportArticlePath(
  HOMEBREW_INSTALL_GUIDE,
)}#${HOMEBREW_INSTALL_GUIDE.anchor}`;

/**
 * The command and its guide when the brand names a cask
 * (`web.marketing.homebrewCask`, CAN-7958) and the guide is published,
 * otherwise `null`.
 */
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
