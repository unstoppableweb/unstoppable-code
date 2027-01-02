import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';

export function pluginMcpServerContentHash(
  declaration: Readonly<Record<string, unknown>>,
): string {
  return createHash('sha256')
    .update(stableStringify(declaration))
    .digest('hex');
}
