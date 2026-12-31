import { useCallback, useEffect, useRef, useState } from 'react';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import {
  linkRecordedError,
  recordedErrorOf,
  type UnifiedEntryFoldedPlugin,
} from '@canopy/ui-shared';
import { installRecommendedPlugin } from '@/lib/plugins/installRecommendedPlugin';
import { curatedPluginKey } from '@/lib/onboarding/curatedOnboardingPlugins';

export interface FoldedPluginInstallState {
  status: 'idle' | 'installing' | 'installed' | 'error';
  message?: string;
  recorded?: true;
}

export function useFoldedPluginInstall(
  foldedPlugin: UnifiedEntryFoldedPlugin | undefined,
  installRequest: number,
): {
  pluginInstall: FoldedPluginInstallState;
  installFoldedPlugin: (options?: {
    uiSignal?: AbortSignal;
    canApply?: () => Promise<boolean>;
  }) => Promise<void>;
} {
  const [pluginInstall, setPluginInstall] = useState<FoldedPluginInstallState>({
    status: foldedPlugin?.installed ? 'installed' : 'idle',
  });
  const mounted = useRef(true);
  const installedRef = useRef(foldedPlugin?.installed ?? false);
  const ownerRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      ownerRef.current?.();
    };
  }, []);

  const installFoldedPlugin = useCallback(
    async ({
      uiSignal,
      canApply,
    }: {
      uiSignal?: AbortSignal;
      canApply?: () => Promise<boolean>;
    } = {}): Promise<void> => {
      if (!foldedPlugin || installedRef.current) return;
      const isUiLive = (): boolean => mounted.current && !uiSignal?.aborted;
      if (isUiLive()) {
        if (ownerRef.current) return;
        ownerRef.current = release;
        uiSignal?.addEventListener('abort', onAbort, { once: true });
        setPluginInstall({ status: 'installing' });
      } else if (!canApply) return;
      const canUpdateUi = (): boolean =>
        isUiLive() && ownerRef.current === release;
      function release(): void {
        uiSignal?.removeEventListener('abort', onAbort);
        if (ownerRef.current === release) ownerRef.current = undefined;
      }
      function onAbort(): void {
        if (mounted.current && ownerRef.current === release)
          setPluginInstall({ status: 'idle' });
        release();
      }
      try {
        const plugin = await installRecommendedPlugin(
          [curatedPluginKey(CURATED_PLUGIN_MARKETPLACE_ID, foldedPlugin.key)],
          canApply ?? canUpdateUi,
        );
        if (canUpdateUi()) {
          const installed = plugin !== undefined;
          installedRef.current = installed;
          setPluginInstall({ status: installed ? 'installed' : 'idle' });
        }
      } catch (cause) {
        if (!canUpdateUi()) return;
        linkRecordedError(cause, 'mcp-browse-detail-skills-error');
        setPluginInstall({
          status: 'error',
          message: cause instanceof Error ? cause.message : String(cause),
          ...(recordedErrorOf(cause) ? { recorded: true as const } : {}),
        });
      } finally {
        release();
      }
    },
    [foldedPlugin],
  );

  const installRef = useRef(installFoldedPlugin);
  installRef.current = installFoldedPlugin;
  useEffect(() => {
    if (installRequest > 0) void installRef.current();
  }, [installRequest]);

  return { pluginInstall, installFoldedPlugin };
}
