import type { PersistedVisualReference } from '@canopy/agent-transcript/types';

export const SHOW_VISUAL_TOOL_KEY = 'show_visual';

export const VISUAL_STAGING_RETENTION_MS = 24 * 60 * 60 * 1000;

export const VISUAL_STAGING_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface VisualStagingTarget {
  chatId: string;
}

export interface StageVisualDocument {
  visualId: string;
  html: string;
  title: string;
  maxHeight: number;
  heights?: ReadonlyArray<readonly [number, number]>;
  codexCallId?: string;
}

export interface VisualStagingSidecar {
  version: 1;
  visualId: string;
  chatId: string;
  toolKey: typeof SHOW_VISUAL_TOOL_KEY;
  createdAt: number;
  sha256: string;
  byteLength: number;
  title: string;
  maxHeight: number;
  heights?: ReadonlyArray<readonly [number, number]>;
  codexCallId?: string;
}

export interface StagedVisual {
  sidecar: VisualStagingSidecar;
  html: string;
}

export interface VisualOwnerFence {
  messageId: string;
  toolUseId: string;
  codexCallId?: string;
  claimedAt: number;
}

export interface LinkedToolCall {
  toolUseId: string;
  toolName?: string;
  codexCallId?: string;
}

export type VisualToolIdentityResolver = (
  call: LinkedToolCall,
) => typeof SHOW_VISUAL_TOOL_KEY | undefined;

export interface ExternalizeVisualContext {
  kind: 'provider';
  chatId: string;
  hasStagedEntries(): boolean;
  linkedToolCall(toolUseId: string): LinkedToolCall | undefined;
  resolveToolKey: VisualToolIdentityResolver;
  ownerOf(visualId: string): VisualOwnerFence | undefined;
  reserve(visualId: string, owner: VisualOwnerFence): boolean;
  readStaged(visualId: string): Promise<StagedVisual | undefined>;
  now(): number;
}

export interface PromotedVisual {
  chatId: string;
  visualId: string;
  reference: PersistedVisualReference;
}

export interface VisualStagingStore {
  initialize(now: number): Promise<void>;
  hasEntries(): boolean;
  stagedIds(): ReadonlySet<string>;
  stage(
    target: VisualStagingTarget,
    document: StageVisualDocument,
    now: number,
  ): Promise<VisualStagingSidecar>;
  readCandidate(
    chatId: string,
    visualId: string,
  ): Promise<StagedVisual | undefined>;
  remove(visualId: string): Promise<void>;
  removeChat(chatId: string): Promise<void>;
  sweep(now: number): Promise<{ removed: number; remaining: number }>;
}

export interface ProviderVisualAdmission {
  staging: VisualStagingStore;
  resolveToolKey: VisualToolIdentityResolver;
  now(): number;
}

export interface VisualRepositoryPort<Scope, Build, Options, Commit> {
  stageVisual(
    scope: Scope,
    target: VisualStagingTarget,
    document: StageVisualDocument,
  ): Promise<VisualStagingSidecar>;
  transactProviderEventWith(
    scope: Scope,
    build: Build,
    options: Options,
    admission: { resolveToolKey: VisualToolIdentityResolver },
  ): Promise<Commit>;
}
