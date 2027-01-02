import type { ObservabilityHostServices } from '@canopy/core-runtime/observability';
import {
  captureDesktopInstrumentationError,
  failDesktopOperation,
  startDesktopOperation,
  succeedDesktopOperation,
} from '@canopy/desktop-instrumentation/node';
import type * as AccountProxyUsagePorts from '../account-proxy/service';
import {
  getAccountProxySessionUsage,
  onAccountProxyResponse,
} from '../account-proxy/attribution';
import { readClaudeOauthCredentialsResult } from '../auth/claude-oauth-credentials';
import {
  checkClaudeAuthStatusObserved,
  peekProviderAccountIdentity,
  peekProviderBillingAccountKind,
  warmProviderAccountIdentity,
} from '../auth/provider-auth-state';
import { getCodexRuntimeService } from '../codex/runtime-service';
import { readCopilotUsageSummary } from '../copilot/account-usage';
import { onCopilotUsageChanged } from '../copilot/usage-events';
import { readCursorAccountUsage } from '../cursor/account-usage';
import {
  onAntigravityAccountChanged,
  peekAntigravityAccount,
} from '../antigravity/account';
import {
  fetchMockControlPlaneRecord,
  getMockLlmOrigin,
} from '../lib/e2e-mock-control-plane';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  onOpenCodeAccountsChanged,
  peekOpenCodeAccounts,
} from '../opencode/account-information';
import {
  getOpenAiPricingForCostingSync,
  prewarmOpenAiPricingCache,
} from '../openai-pricing/pricing-client';

type CodexAdmin = ReturnType<
  ReturnType<typeof getCodexRuntimeService>['admin']
>;

export interface DesktopObservabilityHost extends ObservabilityHostServices {
  readPreferences: typeof readPreferencesFile;
  claude: {
    checkAuthStatus: typeof checkClaudeAuthStatusObserved;
    readOauthCredentials: typeof readClaudeOauthCredentialsResult;
  };
  codexAdmin(): CodexAdmin;
  cursor: {
    readUsage: typeof readCursorAccountUsage;
  };
  copilot: {
    readUsage: typeof readCopilotUsageSummary;
    onUsageChanged: typeof onCopilotUsageChanged;
  };
  openCode: {
    peekAccounts: typeof peekOpenCodeAccounts;
    onAccountsChanged: typeof onOpenCodeAccountsChanged;
  };
  antigravity?: {
    peekAccount: typeof peekAntigravityAccount;
    onAccountChanged: typeof onAntigravityAccountChanged;
    refreshAccount(): Promise<void>;
  };
  accountProxy: {
    onResponse: typeof onAccountProxyResponse;
    sessionUsage: typeof getAccountProxySessionUsage;
    loadUsagePorts(): Promise<typeof AccountProxyUsagePorts>;
  };
  e2e: {
    mockLlmOrigin: typeof getMockLlmOrigin;
    fetchControlPlaneRecord: typeof fetchMockControlPlaneRecord;
  };
}

export function createDesktopObservabilityHost(): DesktopObservabilityHost {
  return {
    instrumentation: {
      startOperation: (name, options) => startDesktopOperation(name, options),
      succeedOperation: (name, options) =>
        succeedDesktopOperation(name, options),
      failOperation: (name, reason, options) =>
        failDesktopOperation(name, reason, options),
      captureError: (error, options) =>
        captureDesktopInstrumentationError(error, options),
    },
    accounts: {
      peekIdentity: (provider) => peekProviderAccountIdentity(provider),
      peekBillingAccountKind: (provider) =>
        peekProviderBillingAccountKind(provider),
      warmIdentity: (provider, reason) =>
        warmProviderAccountIdentity(provider, reason),
    },
    pricing: {
      current: () => getOpenAiPricingForCostingSync(),
      prewarm: () => prewarmOpenAiPricingCache(),
    },
    readAuditRetentionDays: async () =>
      (await readPreferencesFile()).auditRetentionDays,
    readPreferences: () => readPreferencesFile(),
    claude: {
      checkAuthStatus: (...args) => checkClaudeAuthStatusObserved(...args),
      readOauthCredentials: (...args) =>
        readClaudeOauthCredentialsResult(...args),
    },
    codexAdmin: () => getCodexRuntimeService().admin(),
    cursor: {
      readUsage: (...args) => readCursorAccountUsage(...args),
    },
    copilot: {
      readUsage: (...args) => readCopilotUsageSummary(...args),
      onUsageChanged: (...args) => onCopilotUsageChanged(...args),
    },
    openCode: {
      peekAccounts: () => peekOpenCodeAccounts(),
      onAccountsChanged: (...args) => onOpenCodeAccountsChanged(...args),
    },
    antigravity: {
      peekAccount: () => peekAntigravityAccount(),
      onAccountChanged: (...args) => onAntigravityAccountChanged(...args),
      refreshAccount: async () =>
        (await import('../antigravity/models')).refreshAntigravityAccount(),
    },
    accountProxy: {
      onResponse: (...args) => onAccountProxyResponse(...args),
      sessionUsage: (...args) => getAccountProxySessionUsage(...args),
      loadUsagePorts: () => import('../account-proxy/service'),
    },
    e2e: {
      mockLlmOrigin: () => getMockLlmOrigin(),
      fetchControlPlaneRecord: (...args) =>
        fetchMockControlPlaneRecord(...args),
    },
  };
}
