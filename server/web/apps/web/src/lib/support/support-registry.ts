import { CONTENT_AUTHORS, type ContentAuthor } from '@/content/authors';
import {
  SUPPORT_CATEGORIES,
  type SupportCategory,
} from '@/content/support/categories';

/** `path` on the support silo's canonical origin; see `supportCanonicalOrigin`. */
export function supportCanonicalUrl(path: string, origin: string): string {
  return new URL(path, origin).toString();
}

export function resolveSupportAuthor(
  id: string,
  authors: Readonly<Record<string, ContentAuthor>> = CONTENT_AUTHORS,
): ContentAuthor | undefined {
  return Object.hasOwn(authors, id) ? authors[id] : undefined;
}

export function resolveSupportCategory(
  id: string,
  categories: Readonly<Record<string, SupportCategory>> = SUPPORT_CATEGORIES,
): SupportCategory | undefined {
  return Object.hasOwn(categories, id) ? categories[id] : undefined;
}
