export type AssertTrue<T extends true> = T;

export type PortMembersAreExhaustive<
  Port,
  Members extends readonly PropertyKey[],
> = [Exclude<keyof Port, Members[number]>] extends [never] ? true : false;

export type PortMembersAreExhaustiveRejectsAnIncompleteList = AssertTrue<
  // @ts-expect-error A member missing from the list makes the check false.
  PortMembersAreExhaustive<
    { first: () => void; second: () => void },
    readonly ['first']
  >
>;
