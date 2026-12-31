import { createContext, useContext, useEffect, useState } from 'react';
import { allowsRemoteImages } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';

const resolvedImages = new Map<string, Promise<string | null>>();

const MAX_RESOLVED_IMAGES = 512;

export function safeRemoteImageUrl(value: string | undefined): string | null {
  if (!value) return null;
  return /^data:image\/(?:png|jpeg|gif|webp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+=*$/i.test(
    value,
  )
    ? value
    : null;
}

export function useRemoteImagesAllowed(): boolean {
  const client = useOptionalCanopyClient();
  const blocked = useContext(RemoteImagesBlockedContext);
  return (
    !blocked && (client === null || allowsRemoteImages(client.capabilities))
  );
}

export const RemoteImagesBlockedContext = createContext(false);

export function useSafeRemoteImageUrl(
  value: string | undefined,
): string | null {
  const [safeUrl, setSafeUrl] = useState<string | null>(null);
  const remoteImages = useRemoteImagesAllowed();
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  useEffect(() => {
    let cancelled = false;
    setSafeUrl(null);
    if (!remoteImages || !value || !window.mcpServers?.resolveRemoteImage)
      return;
    const key = `${discoveryEnabled ? 'e' : 'p'}:${value}`;
    let pending = resolvedImages.get(key);
    if (pending) {
      resolvedImages.delete(key);
      resolvedImages.set(key, pending);
    } else {
      if (resolvedImages.size >= MAX_RESOLVED_IMAGES) {
        const leastRecentlyUsed = resolvedImages.keys().next().value;
        if (leastRecentlyUsed !== undefined) {
          resolvedImages.delete(leastRecentlyUsed);
        }
      }
      pending = Promise.resolve(
        window.mcpServers.resolveRemoteImage(value, {
          enhanced: discoveryEnabled,
        }),
      )
        .then((resolved) => resolved ?? null)
        .catch(() => null);
      resolvedImages.set(key, pending);
      if (discoveryEnabled) {
        const cached = pending;
        void cached.then((resolved) => {
          if (resolved === null && resolvedImages.get(key) === cached)
            resolvedImages.delete(key);
        });
      }
    }
    void pending.then((resolved) => {
      if (!cancelled) setSafeUrl(safeRemoteImageUrl(resolved ?? undefined));
    });
    return (): void => {
      cancelled = true;
    };
  }, [remoteImages, value, discoveryEnabled]);
  return safeUrl;
}
