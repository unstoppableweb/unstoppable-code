import type { ArchiveChangedFile } from '@canopy/protocol/canopy-core';

export type ChangedFileStatus = ArchiveChangedFile['status'];

export interface ChangedFileInfo extends ArchiveChangedFile {
  binary?: boolean;
}
