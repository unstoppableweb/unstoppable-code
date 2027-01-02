import type { FileTabViewMode } from '@canopy/desktop-shared/types';
import { defaultFileViewMode } from '@canopy/ui-app/file-kind';

export function initialFileTabViewMode(
  filename: string,
): FileTabViewMode | undefined {
  return defaultFileViewMode(filename);
}
