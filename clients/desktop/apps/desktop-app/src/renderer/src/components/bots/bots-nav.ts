export function botsNavHiddenKeys(
  experimentHiddenKeys: readonly string[],
  botsSectionVisible: boolean,
): readonly string[] {
  return botsSectionVisible
    ? [...experimentHiddenKeys, 'app-advisor']
    : experimentHiddenKeys;
}
