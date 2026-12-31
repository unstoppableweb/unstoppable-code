'use client';

import { useEffect, useState } from 'react';
import { imageReferrerPolicyFor } from './first-party-image-referrer';

const results = new Map<string, boolean | undefined>();
const pending = new Map<string, Promise<boolean | undefined>>();

const SAMPLE = 24;
const OPAQUE_ALPHA = 230;
const OPAQUE_SHARE = 0.9;

function measure(src: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || typeof Image === 'undefined') {
      resolve(undefined);
      return;
    }
    const image = new Image();
    if (!src.startsWith('data:')) image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.referrerPolicy = imageReferrerPolicyFor(src);
    image.onload = (): void => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = SAMPLE;
        canvas.height = SAMPLE;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) {
          resolve(undefined);
          return;
        }
        context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
        const { data } = context.getImageData(0, 0, SAMPLE, SAMPLE);
        let edge = 0;
        let opaque = 0;
        for (let y = 0; y < SAMPLE; y += 1)
          for (let x = 0; x < SAMPLE; x += 1) {
            if (x !== 0 && y !== 0 && x !== SAMPLE - 1 && y !== SAMPLE - 1)
              continue;
            edge += 1;
            if ((data[(y * SAMPLE + x) * 4 + 3] ?? 0) >= OPAQUE_ALPHA)
              opaque += 1;
          }
        resolve(edge > 0 && opaque / edge >= OPAQUE_SHARE);
      } catch {
        resolve(undefined);
      }
    };
    image.onerror = (): void => resolve(undefined);
    image.src = src;
  });
}

function edgeOpacity(src: string): Promise<boolean | undefined> {
  const known = pending.get(src);
  if (known) return known;
  const next = measure(src).then((result) => {
    results.set(src, result);
    return result;
  });
  pending.set(src, next);
  return next;
}

export function useLogoOpaqueEdges(src: string | undefined): boolean {
  const [opaque, setOpaque] = useState<boolean>(() =>
    src === undefined ? false : results.get(src) === true,
  );
  useEffect(() => {
    if (src === undefined) {
      setOpaque(false);
      return undefined;
    }
    if (results.has(src)) {
      setOpaque(results.get(src) === true);
      return undefined;
    }
    let live = true;
    void edgeOpacity(src).then((result) => {
      if (live) setOpaque(result === true);
    });
    return (): void => {
      live = false;
    };
  }, [src]);
  return opaque;
}
