import { redactUrl } from '../privacy';
import {
  maskReplayAttribute,
  recordReplayText,
} from './posthog-replay-masking';
import type { PostHogConfig } from 'posthog-js';
import {
  isPostHogRoute,
  POSTHOG_MAIN_ROUTE,
  type PostHogRoute,
} from '../posthog-routes';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '../posthog-replay-privacy';
import { isRendererSchemeUrl } from '@canopy/desktop-shared/lib/renderer-scheme';

function isLocalRendererRequest(url: string): boolean {
  return url.startsWith('file:') || isRendererSchemeUrl(url);
}

export type PostHogSessionRecordingOptions = Readonly<
  NonNullable<PostHogConfig['session_recording']>
>;

export function buildPostHogSessionRecordingOptions(
  getRoute: () => PostHogRoute | undefined,
): PostHogSessionRecordingOptions {
  return Object.freeze({
    maskAllInputs: true,
    maskInputFn: (): string => '********',
    maskTextSelector: '*',
    maskTextFn: recordReplayText,
    maskAllElementAttributes: false,
    maskAttributeFn: maskReplayAttribute,
    slimDOMOptions: Object.freeze({ comment: true }),
    blockClass: POSTHOG_REPLAY_BLOCK_CLASS,
    blockSelector:
      'webview, iframe, canvas, video, input[type="file"], input[type="hidden"], .monaco-aria-container',
    recordCrossOriginIframes: false,
    captureCanvas: Object.freeze({ recordCanvas: false }),
    recordHeaders: false,
    recordBody: false,
    maskCapturedNetworkRequestFn: <T extends { name?: string; url?: string }>(
      request: T,
    ): T | null => {
      try {
        if (
          Object.keys(request).length === 1 &&
          typeof request.name === 'string'
        ) {
          const route = getRoute();
          return {
            ...request,
            name: isPostHogRoute(route) ? route : POSTHOG_MAIN_ROUTE,
          };
        }
        if (
          (typeof request.name === 'string' &&
            isLocalRendererRequest(request.name)) ||
          (typeof request.url === 'string' &&
            isLocalRendererRequest(request.url))
        ) {
          return null;
        }
        return {
          ...request,
          ...(typeof request.name === 'string' && {
            name: redactUrl(request.name),
          }),
          ...(typeof request.url === 'string' && {
            url: redactUrl(request.url),
          }),
        };
      } catch {
        return null;
      }
    },
  });
}
