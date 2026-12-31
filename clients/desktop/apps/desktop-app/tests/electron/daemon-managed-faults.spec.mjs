import { test } from '@playwright/test';
import {
  GATEWAY_FAULTS,
  runNativeSurvivalBatch,
} from './nativeSurvivalFixture.mjs';

test.skip(
  !['darwin', 'linux'].includes(process.platform),
  'The retained-process fixture requires a supported POSIX daemon artifact.',
);

for (const mode of ['governed-native', 'ai-credits']) {
  for (const provider of ['claude', 'codex']) {
    for (const condition of [
      'unknown-policy',
      'organization-loss',
      'exhausted',
      'revoked',
      'disconnected',
    ]) {
      test(`${mode} ${provider} isolates ${condition} after quit without billing fallback`, async ({}, testInfo) => {
        test.setTimeout(360_000);
        await runNativeSurvivalBatch(
          {
            mode,
            provider,
            adverseConditions: [condition],
            qualifyLease: false,
          },
          testInfo,
        );
      });
    }
  }
}

for (const [mode, conditions] of Object.entries(GATEWAY_FAULTS)) {
  for (const provider of ['claude', 'codex']) {
    for (const condition of conditions) {
      const title =
        condition === 'key-rotated'
          ? `${mode} ${provider} finishes on a key rotated after quit`
          : `${mode} ${provider} isolates ${condition} after quit without a fallback route`;
      test(title, async ({}, testInfo) => {
        test.setTimeout(360_000);
        await runNativeSurvivalBatch(
          {
            mode,
            provider,
            adverseConditions: [condition],
            qualifyLease: false,
          },
          testInfo,
        );
      });
    }
  }
}
