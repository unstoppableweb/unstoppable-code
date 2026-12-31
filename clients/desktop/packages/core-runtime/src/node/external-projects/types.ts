import type {
  CoreWorkspaceExternalProjectProvider as ExternalProjectProvider,
  CoreWorkspaceExternalProjectSession,
  CoreWorkspaceExternalProjectSurface as ExternalProjectSurface,
} from '@canopy/protocol/canopy-core';

export type DiscoveredSession = CoreWorkspaceExternalProjectSession;

export type DiscoveryEnvironment = Readonly<Record<string, string | undefined>>;

export interface DiscoveredRoot {
  provider: ExternalProjectProvider;
  surface: ExternalProjectSurface;
  surfaces?: ExternalProjectSurface[];
  rootPath: string;
  displayName?: string;
  lastActivityAt: string | null;
  sessions: DiscoveredSession[];
}

export interface DiscoveryDiagnostic {
  source: string;
  message: string;
}

export interface AdapterResult {
  roots: DiscoveredRoot[];
  diagnostics: DiscoveryDiagnostic[];
  detected: boolean;
}

export {
  DEFAULT_DISCOVERY_LIMITS,
  type DiscoveryLimits,
} from './discovery-limits';
