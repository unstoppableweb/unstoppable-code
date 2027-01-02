const emptyModule = (): object => ({});

export function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}
