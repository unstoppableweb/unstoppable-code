export type ArchivedContainerState = 'archived' | 'deleted';

export function getArchivedContainerStateLabel(
  state: ArchivedContainerState,
): 'Archived' | 'Deleted' {
  return state === 'archived' ? 'Archived' : 'Deleted';
}

export function getArchivedContainerStateDescription(
  state: ArchivedContainerState,
  formattedExpiresAt: string,
): string {
  return state === 'archived'
    ? 'Kept until you delete it. Delete it to start the retention countdown again.'
    : `Removed on ${formattedExpiresAt} unless you restore or archive it first.`;
}

export function matchesArchivedQuery(
  query: string,
  ...fields: (string | undefined)[]
): boolean {
  if (query.length === 0) return true;
  return fields.some((field) => field?.toLowerCase().includes(query) === true);
}
