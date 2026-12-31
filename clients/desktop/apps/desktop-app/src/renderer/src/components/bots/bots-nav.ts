/**
 * The sidebar nav keys hidden while the Bots section shows (BOTS-08): the
 * Orchestrator's nav row, which the section's default Bot row replaces. Its
 * stored position is kept, so turning Bots off restores the row in place.
 */
export function botsNavHiddenKeys(
  experimentHiddenKeys: readonly string[],
  botsSectionVisible: boolean,
): readonly string[] {
  return botsSectionVisible
    ? [...experimentHiddenKeys, 'app-advisor']
    : experimentHiddenKeys;
}
