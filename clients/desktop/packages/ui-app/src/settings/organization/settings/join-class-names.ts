export function joinClassNames(...names: readonly string[]): string {
  return names.filter((name) => name !== '').join(' ');
}
