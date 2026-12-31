import { assertOfficeArchiveExpansion } from './office-expansion';
import type { OfficeArchiveData } from './office-archive';

export const XLSX_MAX_STRUCTURE_MARKERS = 200_000;

export function assertXlsxStructure(
  entries: readonly OfficeArchiveData[],
): void {
  let markers = 0;
  assertOfficeArchiveExpansion(entries, (chunk) => {
    for (const byte of chunk) {
      if (byte === 0x3c && ++markers > XLSX_MAX_STRUCTURE_MARKERS)
        throw new Error('Workbook exceeds the source structure budget.');
    }
  });
}
