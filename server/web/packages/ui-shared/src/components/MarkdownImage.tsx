'use client';

import {
  type ComponentPropsWithoutRef,
  createContext,
  type JSX,
  type ReactNode,
  useContext,
  useState,
} from 'react';

/**
 * Which sources a markdown image may load from, for a host showing Markdown
 * another computer or an agent wrote (the web app, CAN-9440). A source it
 * refuses never becomes a request: a relative, network-path or same-site one
 * would otherwise reach the host's own origin with its cookies. Without a
 * policy, every source loads.
 */
export type MarkdownImageSourcePolicy = (src: string) => boolean;

const MarkdownImageSourcePolicyContext =
  createContext<MarkdownImageSourcePolicy | null>(null);

export function MarkdownImageSourcePolicyProvider({
  value,
  children,
}: {
  readonly value: MarkdownImageSourcePolicy;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <MarkdownImageSourcePolicyContext.Provider value={value}>
      {children}
    </MarkdownImageSourcePolicyContext.Provider>
  );
}

/**
 * Whether an image from remote content may load: `https:` or `data:image/`
 * only, as the desktop allows for a paired chat. Network paths (`//host`,
 * `\\host`), relative and root-relative paths, `http:` and every other scheme
 * are refused. Leading whitespace is ignored.
 */
export function isRemoteContentImageSource(src: string): boolean {
  const source = src.trimStart();
  return /^https:\/\//i.test(source) || /^data:image\//i.test(source);
}

/**
 * Announced stand-in for a markdown image that is unavailable: a failed load,
 * or a local path the host could not resolve.
 */
export function MarkdownImageUnavailable({
  alt,
}: {
  readonly alt?: string;
}): JSX.Element {
  const trimmedAlt = alt?.trim();
  // Mirrors the desktop local-image fallback so every unavailable image in a
  // transcript reads the same, on desktop and on the web.
  const label = trimmedAlt
    ? `${trimmedAlt} (image unavailable)`
    : 'Image unavailable';
  return (
    <span
      data-testid="markdown-image-unavailable"
      className="text-xs fg-secondary"
      role="img"
      aria-label={label}
    >
      {label}
    </span>
  );
}

/**
 * Markdown image that swaps to {@link MarkdownImageUnavailable} when it fails
 * to load. The failure is keyed by source: a failed `src` is not retried, and
 * only a new `src` (a streamed URL completing, an edited message) tries again,
 * without an effect. It stays one stable component type so streaming
 * re-renders never remount the image. It lives in a client module because the
 * default overrides also reach ServerMarkdown. A source the host's
 * {@link MarkdownImageSourcePolicy} refuses never becomes a request.
 */
export function MarkdownImage({
  src,
  alt,
  onError,
  ...props
}: ComponentPropsWithoutRef<'img'>): JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | undefined>();
  const allows = useContext(MarkdownImageSourcePolicyContext);
  if (allows !== null && (typeof src !== 'string' || !allows(src))) {
    return <MarkdownImageUnavailable alt={alt} />;
  }
  if (typeof src === 'string' && failedSrc === src) {
    return <MarkdownImageUnavailable alt={alt} />;
  }
  return (
    <img
      {...props}
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={(event) => {
        onError?.(event);
        if (typeof src === 'string') setFailedSrc(src);
      }}
    />
  );
}
