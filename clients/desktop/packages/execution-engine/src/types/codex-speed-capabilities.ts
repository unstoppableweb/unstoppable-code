import type { AiCreditsRoutingState } from '@canopy/agent-transcript/chat-state/types';
import type { CodexSpeedRouteFacts } from '../lib/codex-speed-availability';

export type CodexSpeedTierSource =
  | 'serviceTiers'
  | 'additionalSpeedTiers'
  | 'unknown';

export interface CodexSpeedCatalogModel {
  id: string;
  model: string;
  tiers: string[] | null;
  source: CodexSpeedTierSource;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  reasoningEfforts?: string[];
  contextWindow?: number;
  maxContextWindow?: number;
  autoCompactTokenLimit?: number;
  effectiveContextWindowPercent?: number;
}

export interface CodexSpeedCatalogDenial {
  model: string;
  expiresAt: number;
  route?: 'account-proxy';
}

export interface CodexSpeedRouteCatalog {
  revision: number;
  status: 'ready' | 'unknown';
  fetchedAt: number | null;
  expiresAt: number | null;
  truncated: boolean;
  models: CodexSpeedCatalogModel[];
  error?: string;
}

export type CodexSpeedCatalogRoute = 'account-proxy';

export interface CodexSpeedCatalog {
  generation: number;
  status: 'ready' | 'unknown';
  fetchedAt: number | null;
  expiresAt: number | null;
  truncated: boolean;
  models: CodexSpeedCatalogModel[];
  denials: CodexSpeedCatalogDenial[];
  error?: string;
  routes?: Partial<Record<CodexSpeedCatalogRoute, CodexSpeedRouteCatalog>>;
}

export interface CodexSpeedReadCapabilitiesOptions {
  force?: boolean;
  route?: CodexSpeedCatalogRoute;
}

export interface CodexSpeedSetActiveRequest {
  consumerId: string;
  active: boolean;
}

export interface CodexSpeedChatBilling {
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
}

export type CodexSpeedRouteContext =
  | {
      kind: 'chat';
      projectId: string;
      worktreeId: string;
      chatId: string;
      billing?: CodexSpeedChatBilling;
    }
  | {
      kind: 'home';
      projectId?: string;
      billingFramework?: 'subscription' | 'ai-credits';
      executionHarness?: 'claude' | 'codex' | 'cursor';
    }
  | { kind: 'defaults' };

export interface ReadCodexSpeedRouteRequest {
  context: CodexSpeedRouteContext;
  model?: string | null;
  modelSelection?: 'explicit' | 'auto';
}

export interface CodexSpeedApi {
  readRoute: (
    request: ReadCodexSpeedRouteRequest,
  ) => Promise<CodexSpeedRouteFacts>;
  readCapabilities: (
    options?: CodexSpeedReadCapabilitiesOptions,
  ) => Promise<CodexSpeedCatalog>;
  setActive: (request: CodexSpeedSetActiveRequest) => Promise<void>;
  onChanged: (callback: (catalog: CodexSpeedCatalog) => void) => () => void;
}
