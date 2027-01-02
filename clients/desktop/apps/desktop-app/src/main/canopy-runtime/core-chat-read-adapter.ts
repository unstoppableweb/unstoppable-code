import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export function unservedRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop chats do not serve this revision.',
    details: { unsupported: ['revision'], reason: 'unserved' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export async function desktopScreenAttachmentPreview(
  bytes: Uint8Array,
  paths: readonly string[],
): Promise<'shown' | 'hidden' | 'unavailable'> {
  const { secretSafeView, SecretViewHiddenError } =
    await import('../agent-secrets/view-redaction');
  try {
    await secretSafeView({ kind: 'bytes', bytes, paths: [...paths] });
    return 'shown';
  } catch (error) {
    return error instanceof SecretViewHiddenError ? 'hidden' : 'unavailable';
  }
}
