export function joinClassNames(
  ...names: ReadonlyArray<string | false | null | undefined>
): string {
  return names.filter((name): name is string => !!name).join(' ');
}
