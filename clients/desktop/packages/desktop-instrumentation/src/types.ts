import type { PostHogSessionBridge } from './client/posthog-session';
import type { PostHogRoute } from './posthog-routes';
import type { PostHogAccountSource } from './posthog-account';
import type { DesktopInstrumentationInitFailureReason } from '@canopy/execution-engine/types/observability';

export type DesktopInstrumentationProvider = 'posthog';

export type DesktopInstrumentationSurface = 'main' | 'app-advisor';

export type DesktopInstrumentationFailureReason =
  | 'error'
  | 'abandoned'
  | 'other';

export type DesktopInstrumentationContextValue =
  | string
  | number
  | boolean
  | null
  | undefined;

export type DesktopInstrumentationContext = Record<
  string,
  DesktopInstrumentationContextValue
>;

export type DesktopInstrumentationFeatureFlagValue =
  | string
  | number
  | boolean
  | null
  | undefined;

export interface DesktopInstrumentationOperationOptions {
  operationKey?: string;
  context?: DesktopInstrumentationContext;
  description?: string;
}

export interface DesktopInstrumentationInitResult {
  enabled: boolean;
  provider: DesktopInstrumentationProvider;
  reason?: 'disabled' | DesktopInstrumentationInitFailureReason;
}

export interface PostHogRuntimeFlags {
  captureEnabled: unknown;
  sessionReplaySampleRate: unknown;
  autocaptureEnabled?: unknown;
  productAnalytics?: unknown;
  errorReports?: unknown;
  sessionReplay?: unknown;
}

export interface PostHogRouteSource {
  getSnapshot(): PostHogRoute;
  subscribe(listener: (route: PostHogRoute) => void): () => void;
}

export interface DesktopInstrumentationClientInitOptions {
  posthogFlags?: {
    getSnapshot: () => Promise<PostHogRuntimeFlags>;
    onSnapshotChanged: (
      listener: (flags: PostHogRuntimeFlags) => void,
    ) => () => void;
  };
  surface: DesktopInstrumentationSurface;
  getPostHogAnonymousId?: () => Promise<string | null>;
  posthogAccount?: PostHogAccountSource;
  posthogSession?: PostHogSessionBridge;
  posthogRoutes?: PostHogRouteSource;
  onProviderInitialized?: (result: DesktopInstrumentationInitResult) => void;
}

export interface DesktopInstrumentationErrorOptions {
  context?: DesktopInstrumentationContext;
}
