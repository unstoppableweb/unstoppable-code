import type { DesktopBrandRuntime } from '@canopy/protocol/brand';

const FAVICON_LINK_ID = 'brand-favicon';

function buildSvgFaviconHref(svgContent: string): string {
  if (typeof window !== 'undefined' && typeof window.btoa === 'function') {
    return `data:image/svg+xml;base64,${window.btoa(unescape(encodeURIComponent(svgContent)))}`;
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(svgContent)}`;
}

export function applyBrandDocumentHead(brand: DesktopBrandRuntime): void {
  if (typeof document === 'undefined') return;

  document.title = brand.web.title || brand.displayName;

  const head = document.head;
  if (!head) return;

  let link = document.getElementById(FAVICON_LINK_ID) as HTMLLinkElement | null;
  if (!link) {
    link = document.createElement('link');
    link.id = FAVICON_LINK_ID;
    link.rel = 'icon';
    head.appendChild(link);
  }

  const svgContent = brand.assets.logoSvg;
  if (svgContent && svgContent.includes('<svg')) {
    link.type = 'image/svg+xml';
    link.href = buildSvgFaviconHref(svgContent);
  }
}
