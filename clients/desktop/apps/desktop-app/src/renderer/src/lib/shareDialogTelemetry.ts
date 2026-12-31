import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import type { ShareRequestSource } from '@canopy/desktop-shared/lib/skill-share-nudge';

const OPERATION_NAME = 'canopy.share_dialog';

export function trackShareDialogOpen(
  resourceKind: 'skill' | 'plugin' | 'pipeline' | 'artifact',
  source: ShareRequestSource,
): void {
  const context = { resource_kind: resourceKind, source };
  startClientOperation(OPERATION_NAME, { context });
  succeedClientOperation(OPERATION_NAME, { context });
}
