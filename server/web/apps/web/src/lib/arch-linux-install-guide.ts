import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';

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
