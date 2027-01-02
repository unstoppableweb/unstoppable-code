import { CreditsPurchaseProvider } from '@canopy/ui-app/credits';
import '@xyflow/react/dist/style.css';
import { OrgProjectDeepLinkBridge } from '@/lib/openOrgProjectDeepLink';
import { OrgProjectAddStoreBridge } from '@/lib/orgProjectCatalogAdd';
import { OnboardingTipsPreferencesBridge } from '@/components/onboarding-tips/OnboardingTipsPreferencesBridge';
import { SuggestionsPreferencesBridge } from '@/components/suggestions/SuggestionsPreferencesBridge';
import { SuggestionsProvider } from '@canopy/ui-app/suggestions';
import './styles/app-styles';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import {
  initClaudeModels,
  initCodexModels,
  initOllamaModels,
  initModelAliases,
  omitModelFeatureFlags,
  type ClaudeModelEntry,
  type CodexModelEntry,
  type OllamaModelEntry,
} from '@canopy/desktop-shared/types';
import { replaceModelFamilyMetadata } from '@canopy/desktop-shared/model-config';
import {
  initializeDesktopInstrumentationClient,
  disposePostHogInstrumentationClient,
  reportClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { setPanelErrorSink } from '@canopy/ui-shared/panels';
import { createPostHogFlagSource } from '@/lib/instrumentation/posthog-flag-source';
import { createPostHogRouteSource } from '@/lib/instrumentation/posthog-route-source';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { isChatTabInScopingContext } from '@/lib/contextScope';
import { brand } from '@/lib/brand';
import { applyBrandDocumentHead } from '@/lib/brandDocumentHead';
import { installBrandDefaultTheme, installUiZoomMetrics } from '@/lib/theme';
import { installWindowCornerRadius } from '@/lib/windowCornerRadius';
import { RootErrorBoundary } from './components/shared/RootErrorBoundary';
import { DesktopSharedArtifactsHostProvider } from './components/shared-artifacts/DesktopSharedArtifactsHost';
import { installRendererErrorLogging } from './lib/renderer-error-logging';
import { installSurfacedErrorRecording } from '@/lib/surfaced-error-recording';
import {
  disposeClaudeTerminalSubscriptions,
  initClaudeTerminalSubscriptions,
} from '@/stores/claudeTerminalStore';
import {
  disposeTerminalActivitySubscriptions,
  initTerminalActivitySubscriptions,
} from '@/stores/terminalActivityStore';
import { DesktopIssueReferenceRegistryProvider } from '@/components/chat/DesktopIssueReferenceRegistryProvider';
import { CanopyClientProvider } from '@canopy/app-state';
import { HostMermaidExportProvider } from '@canopy/ui-app/mermaid-image-clipboard';
import { postDiagramExportToast } from './lib/diagram-export-toast';
import { ensureReferencePreviewInvalidation } from './components/chat/referencePreviewDecoration';
import {
  initializeChatEnrichmentModes,
  disposeChatEnrichmentModes,
} from './lib/chat-enrichment-modes';
import {
  initializeMarkdownMathPreference,
  disposeMarkdownMathPreference,
} from './lib/markdown-math-preference';
import { DesktopFileSessionRuntime } from './components/chat/DesktopFileSessionRuntime';
import { ipcCanopyClient } from './client/ipc-canopy-client';
import { installWebCoreAgentTasksPublisher } from './cloud-chats/web-core-agent-tasks-publisher';
import { LifecycleJournalQuarantineHost } from '@canopy/ui-app/lifecycle-journal';
import { DesktopWorktreeDiscardHost } from './components/worktree/DesktopWorktreeDiscardHost';
import { DesktopProjectDeletionDiscardHost } from './components/worktree/DesktopProjectDeletionDiscardHost';
import { DesktopTerminalRuntime } from './client/DesktopTerminalRuntime';
import { EarlyAccessUiProviders } from './components/EarlyAccessUiProviders';
import { DesktopCostCurrencyProvider } from './components/activity/cost/DesktopCostCurrencyProvider';
import { localPlatform } from '@/lib/local-platform';
import { WorkspaceStartupGate } from './components/startup/WorkspaceStartupGate';
import { followMainProcessAccountChanges } from '@/lib/canopyCloudAccountChange';
import { purgeStoredPairedChatDrafts } from '@/lib/chatDraftStorage';

type RendererSurface = 'main' | 'app-advisor';

export function startRenderer(
  surface: RendererSurface,
  RootApp: ComponentType,
): void {
  applyBrandDocumentHead(brand);
  installBrandDefaultTheme();
  installUiZoomMetrics();
  void installWindowCornerRadius();
  hydrateModelRegistries();
  installRendererRuntime();

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error('Root element not found');
  }

  const isMainSurface = surface === 'main';
  document.documentElement.dataset.platform = localPlatform();
  document.body.dataset.rendererSurface = surface;
  ensureReferencePreviewInvalidation();

  import.meta.hot?.dispose(disposeChatEnrichmentModes);
  import.meta.hot?.dispose(disposeMarkdownMathPreference);
  initializeInstrumentation(surface);
  void Promise.all([
    initializeChatEnrichmentModes(),
    initializeMarkdownMathPreference(),
  ]).then(() => {
    if (__CANOPY_E2E__) {
      if (isMainSurface)
        window.__CANOPY_REACT_WORK__?.markStartup(
          'rendererPreferencesReadyAtMs',
        );
    }
    const root = createRoot(rootElement);
    import.meta.hot?.dispose(() => root.unmount());
    root.render(
      <RootErrorBoundary>
        <WorkspaceStartupGate>
          <CanopyClientProvider client={ipcCanopyClient}>
            <DesktopSharedArtifactsHostProvider>
              <CreditsPurchaseProvider client={ipcCanopyClient}>
                <HostMermaidExportProvider notify={postDiagramExportToast}>
                  <EarlyAccessUiProviders>
                    <SuggestionsProvider>
                      <DesktopCostCurrencyProvider>
                        <DesktopTerminalRuntime />
                        <OrgProjectDeepLinkBridge />
                        <OrgProjectAddStoreBridge />
                        <OnboardingTipsPreferencesBridge />
                        <SuggestionsPreferencesBridge />
                        {isMainSurface && <DesktopFileSessionRuntime />}
                        <LifecycleJournalQuarantineHost
                          client={ipcCanopyClient}
                        />
                        <DesktopWorktreeDiscardHost />
                        {isMainSurface && <DesktopProjectDeletionDiscardHost />}
                        <DesktopIssueReferenceRegistryProvider>
                          <RootApp />
                        </DesktopIssueReferenceRegistryProvider>
                      </DesktopCostCurrencyProvider>
                    </SuggestionsProvider>
                  </EarlyAccessUiProviders>
                </HostMermaidExportProvider>
              </CreditsPurchaseProvider>
            </DesktopSharedArtifactsHostProvider>
          </CanopyClientProvider>
        </WorkspaceStartupGate>
      </RootErrorBoundary>,
    );
  });
}

function hydrateModelRegistries(): void {
  const claudeEntries = (
    window as unknown as { claudeModelEntries?: ClaudeModelEntry[] }
  ).claudeModelEntries;
  if (claudeEntries) {
    initClaudeModels(omitModelFeatureFlags(claudeEntries));
  }

  const aliases = (
    window as unknown as { modelAliases?: Record<string, string> }
  ).modelAliases;
  if (aliases) {
    initModelAliases(aliases);
  }

  const codexEntries = (
    window as unknown as { codexModelEntries?: CodexModelEntry[] }
  ).codexModelEntries;
  replaceModelFamilyMetadata([
    ...(claudeEntries ?? []),
    ...(codexEntries ?? []),
  ]);
  if (codexEntries) {
    initCodexModels(omitModelFeatureFlags(codexEntries));
  }

  const ollamaEntries = (
    window as unknown as { ollamaModelEntries?: OllamaModelEntry[] }
  ).ollamaModelEntries;
  if (ollamaEntries) {
    initOllamaModels(ollamaEntries);
  }
}

function installRendererRuntime(): void {
  void window.api
    .getModelRegistry()
    .then((snapshot) => {
      useModelCatalogStore.getState().hydrate(snapshot);
    })
    .catch(() => {});

  const unsubscribeFromModelRegistry = useModelCatalogStore
    .getState()
    .subscribe({ isTabInOwnerScope: isChatTabInScopingContext });
  const uninstallRendererErrorLogging = installRendererErrorLogging();
  const uninstallSurfacedErrorRecording = installSurfacedErrorRecording();
  const uninstallPanelErrorSink = setPanelErrorSink((error) => {
    reportClientAppError(error, { source: 'panel-layout' });
  });
  initClaudeTerminalSubscriptions();
  initTerminalActivitySubscriptions();
  const stopFollowingAccountChanges = followMainProcessAccountChanges();
  purgeStoredPairedChatDrafts();
  installWebCoreAgentTasksPublisher();
  import.meta.hot?.dispose(() => {
    unsubscribeFromModelRegistry();
    uninstallRendererErrorLogging();
    uninstallSurfacedErrorRecording();
    uninstallPanelErrorSink();
    disposeClaudeTerminalSubscriptions();
    disposeTerminalActivitySubscriptions();
    stopFollowingAccountChanges();
    disposePostHogInstrumentationClient();
  });
}

function initializeInstrumentation(surface: RendererSurface): void {
  void initializeDesktopInstrumentationClient({
    surface,
    posthogFlags: createPostHogFlagSource(),
    getPostHogAnonymousId: () =>
      window.api.observability.getPostHogAnonymousId(),
    posthogAccount: {
      getSnapshot: () => window.api.observability.getPostHogEmailDomain(),
      onSnapshotChanged: (listener) =>
        window.api.observability.onPostHogEmailDomainUpdate(listener),
    },
    posthogRoutes: __CANOPY_POSTHOG_ENABLED__
      ? createPostHogRouteSource(surface)
      : undefined,
    posthogSession: {
      get: () => window.api.observability.getPostHogSession(),
      report: (proposal) =>
        window.api.observability.reportPostHogSessionRotation(proposal),
      subscribe: (callback) =>
        window.api.observability.onPostHogSessionUpdate(callback),
    },
    onProviderInitialized: (result) => {
      if (!result.enabled && result.reason && result.reason !== 'disabled') {
        void window.api.observability
          .recordDesktopInstrumentationInitFailure({
            surface,
            reason: `${result.provider}: ${result.reason}`,
          })
          .catch(() => undefined);
      }
    },
  }).catch(() => undefined);
}
