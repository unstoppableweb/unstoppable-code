const emptyModule = (): object => ({});

export function forgetDoMock(
  owner: Pick<typeof jest, 'doMock' | 'dontMock'>,
  path: string,
): void {
  owner.doMock(path, emptyModule);
  owner.dontMock(path);
}
