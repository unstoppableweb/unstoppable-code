/** CAN-9055: the signing team a release build compiles in; empty when none. */
export function compiledSigningTeamId(
  env?: Readonly<Record<string, string | undefined>>,
): string;
