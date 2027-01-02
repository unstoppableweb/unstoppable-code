export function isImportablePlanFile(filename: string): boolean {
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0) {
    return false;
  }
  const extension = filename.slice(dotIndex + 1).toLowerCase();
  return extension === 'md' || extension === 'txt';
}
