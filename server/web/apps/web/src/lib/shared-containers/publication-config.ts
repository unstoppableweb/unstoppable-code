import { readBooleanSetting } from '@/lib/config/env';

/**
 * Stops shared-container and shared artifact object collection: the GC route
 * answers a successful disabled no-op and the scheduler prunes only the
 * departure notices, which hold no storage objects. It reads the environment
 * on every call through the env schema's one boolean parser (`1`, `true`,
 * `yes`, `on`, any case), as the shared artifact switches do, so a value that
 * passes `web:env:check` never leaves the switch silently off (CAN-8014).
 */
export function isSharedContainerGcDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_CONTAINER_GC_DISABLED');
}
