const noMock = (): object => ({});

export function endMock(name: string): void {
  jest.doMock(name, noMock);
  jest.dontMock(name);
}
