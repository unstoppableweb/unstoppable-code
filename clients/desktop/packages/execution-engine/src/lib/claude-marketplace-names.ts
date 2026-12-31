export function claudeMarketplaceNames(marketplace: {
  readonly id: string;
  readonly name?: string;
  readonly providerStatus?: {
    readonly claude?: { readonly marketplaceName?: string };
  };
}): string[] {
  const names = [
    marketplace.providerStatus?.claude?.marketplaceName,
    marketplace.id,
    marketplace.name,
  ];
  return Array.from(
    new Set(names.filter((name): name is string => Boolean(name))),
  );
}
