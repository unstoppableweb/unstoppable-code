import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';

/**
 * The public Arch Linux install guide: a support article that mirrors
 * `docs/linux-arch-install.md` and shows the shared Linux release signing
 * fingerprint from `apps/web/public/landing/linux-apt-signing.json`. The
 * article is published, but the download page lists the repository only once
 * the stable repository database exists (see `desktop-download-service.ts`).
 */
export const ARCH_LINUX_INSTALL_GUIDE = {
  category: 'getting-started',
  slug: 'install-on-arch-linux',
} as const;

export const ARCH_LINUX_INSTALL_GUIDE_PATH = supportArticlePath(
  ARCH_LINUX_INSTALL_GUIDE,
);

export function isArchLinuxInstallGuidePublished(): boolean {
  return (
    findPublishedSupportArticle(
      ARCH_LINUX_INSTALL_GUIDE.category,
      ARCH_LINUX_INSTALL_GUIDE.slug,
    ) !== undefined
  );
}
