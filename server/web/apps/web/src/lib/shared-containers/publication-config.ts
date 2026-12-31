import { readBooleanSetting } from '@/lib/config/env';

export function isSharedContainerGcDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_CONTAINER_GC_DISABLED');
}
