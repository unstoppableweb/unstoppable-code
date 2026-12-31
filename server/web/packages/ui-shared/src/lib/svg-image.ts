import DOMPurify from 'dompurify';

export const SVG_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const SVG_MEDIA_TYPE = 'image/svg+xml';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const LOCAL_FRAGMENT = /^#[^\s#]+$/;

function dropNonLocalUseElements(root: Element): void {
  for (const use of Array.from(root.getElementsByTagName('use'))) {
    const reference =
      use.getAttribute('href') ?? use.getAttributeNS(XLINK_NAMESPACE, 'href');
    if (reference === null || !LOCAL_FRAGMENT.test(reference.trim())) {
      use.remove();
    }
  }
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function svgImageDataUrl(bytes: ArrayBuffer): string | null {
  if (bytes.byteLength === 0 || bytes.byteLength > SVG_IMAGE_MAX_BYTES) {
    return null;
  }
  if (!DOMPurify.isSupported) return null;
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const fragment = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['use'],
    FORBID_TAGS: ['foreignObject', 'script', 'a'],
    RETURN_DOM_FRAGMENT: true,
  });
  const roots = Array.from(fragment.children);
  const root = roots[0];
  if (
    roots.length !== 1 ||
    root === undefined ||
    root.namespaceURI !== 'http://www.w3.org/2000/svg' ||
    root.localName !== 'svg'
  ) {
    return null;
  }
  dropNonLocalUseElements(root);
  return `data:${SVG_MEDIA_TYPE};base64,${base64(
    new XMLSerializer().serializeToString(root),
  )}`;
}
