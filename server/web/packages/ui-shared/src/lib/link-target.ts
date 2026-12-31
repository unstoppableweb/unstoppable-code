export function opensInNewTab(href: string): boolean {
  return /^https?:\/\//i.test(href);
}
