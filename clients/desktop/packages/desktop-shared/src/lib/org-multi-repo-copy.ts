export function orgOutsideRepositoriesText(
  repositories: readonly string[],
  organizationName: string,
): string {
  return `${outsideRepositories(repositories, organizationName)} Choose repositories that belong to ${organizationName}.`;
}

function outsideRepositories(
  repositories: readonly string[],
  organizationName: string,
): string {
  const [first, second] = repositories;
  if (first === undefined)
    return `Some repositories don't belong to ${organizationName}.`;
  if (repositories.length === 1)
    return `${first} doesn't belong to ${organizationName}.`;
  const listed =
    repositories.length === 2 && second !== undefined
      ? `${first} and ${second}`
      : `${repositories.slice(0, -1).join(', ')}, and ${repositories[repositories.length - 1] ?? ''}`;
  return `${listed} don't belong to ${organizationName}.`;
}

export function orgOutsideRepositoryTooltipText(
  repository: string,
  organizationName: string,
): string {
  return `${repository} doesn't belong to ${organizationName}.`;
}

export function orgRepositoryCheckFailedText(organizationName: string): string {
  return `Couldn't check this repository with ${organizationName}. Try again.`;
}

export function orgRepositoryRemoteUnreadableText(repository: string): string {
  return `Couldn't read the git remote of ${repository}. Try again.`;
}

export function orgRepositoriesSyncFailedText(
  organizationName: string,
): string {
  return `Couldn't update this project in ${organizationName}. Try again.`;
}
