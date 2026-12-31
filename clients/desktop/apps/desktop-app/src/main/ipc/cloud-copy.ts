import { z } from 'zod';
import {
  IPC_CHANNELS,
  type CloudCopyAnalyzeResult,
} from '@canopy/desktop-shared/types';
import type {
  RendererRelayEvent,
  RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import { analyzeForCloudCopy } from '../cloud-copy/analyze-for-cloud-copy';
import { bindCloudCopyAnalysis } from '../pipelines/pipeline-package-service';
import { cloudChatsEnabled, signedInAccountId } from './cloud-chats';
import { registerIpcHandler } from './register';

const analyzeSchema = z.strictObject({
  entryId: z.string().min(1).max(512),
  expectedAccountId: z.string().min(1).max(256),
});

export function registerCloudCopyHandlers(
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
): void {
  registerIpcHandler(
    IPC_CHANNELS.cloudCopyAnalyze,
    async (event, raw: unknown): Promise<CloudCopyAnalyzeResult> => {
      let trusted = false;
      try {
        trusted = resolveSurface(event).surface === 'main';
      } catch {}
      if (!trusted) throw new Error('Untrusted cloud copy sender.');
      const request = analyzeSchema.parse(raw);
      if (!cloudChatsEnabled()) return { ok: false, reason: 'disabled' };
      const signedIn = await signedInAccountId();
      if (signedIn === null) return { ok: false, reason: 'signed-out' };
      if (signedIn !== request.expectedAccountId)
        return { ok: false, reason: 'account-mismatch' };
      const result = await analyzeForCloudCopy(request.entryId, signedIn);
      if (result.ok)
        await bindCloudCopyAnalysis(
          result.analysis.analysisId,
          signedIn,
          result.audience,
        );
      return result;
    },
  );
}
