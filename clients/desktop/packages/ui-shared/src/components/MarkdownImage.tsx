'use client';

import {
  type ComponentPropsWithoutRef,
  createContext,
  type JSX,
  type ReactNode,
  useContext,
  useState,
} from 'react';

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

export function isRemoteContentImageSource(src: string): boolean {
  const source = src.trimStart();
  return /^https:\/\//i.test(source) || /^data:image\//i.test(source);
}

export function MarkdownImageUnavailable({
  alt,
}: {
  readonly alt?: string;
}): JSX.Element {
  const trimmedAlt = alt?.trim();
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
