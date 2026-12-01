import { readBooleanSetting } from '@/lib/config/env';

/**
 * The shared-container kill switches. Each reads the environment on every
 * call through the env schema's one boolean parser (`1`, `true`, `yes`, `on`,
 * any case), as the shared artifact switches do, so a value that passes
 * `web:env:check` never leaves a switch silently off (CAN-8014).
 */

/**
 * Server-side rollout gate for storage-producing shared-container operations.
 * Downloads remain available so closing publication never strands revisions
 * that were already committed.
 */
export function isSharedContainerPublicationDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_CONTAINER_PUBLICATION_DISABLED');
}

/**
 * Stops shared-container and shared artifact object collection: the GC route
 * answers a successful disabled no-op and the scheduler prunes only the
 * departure notices, which hold no storage objects.
 */
export function isSharedContainerGcDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_CONTAINER_GC_DISABLED');
}
