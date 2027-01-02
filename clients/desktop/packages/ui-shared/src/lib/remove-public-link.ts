export type RemovePublicLinkRemainingAudience = {
  readonly name: string;
  readonly personal?: boolean;
};

export function removePublicLinkMessage(
  remaining?: RemovePublicLinkRemainingAudience,
): string {
  if (remaining === undefined) {
    return "Anyone with the link will lose access, and it won't show up in shared lists anymore. You can share it again later.";
  }
  if (remaining.personal === true) {
    return 'Anyone else with the link will lose access. It stays in your Personal context.';
  }
  const { name } = remaining;
  return `People outside ${name} who have the link will lose access. ${name} members keep access, including through links they already have.`;
}
