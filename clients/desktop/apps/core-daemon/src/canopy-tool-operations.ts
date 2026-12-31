import type { CanopyDispatcher } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionDefinitionMap,
  CanopyQueryDefinitionMap,
} from '@canopy/protocol/canopy-core';

export type OperationRow = Readonly<Record<string, readonly string[]>>;

class CanopyToolOperationRefusedError extends Error {
  constructor(readonly operation: string) {
    super('This tool cannot call that operation.');
    this.name = 'CanopyToolOperationRefusedError';
  }
}

function narrowed<Options extends { caller: CanopyCallerDescriptor }>(
  grants: readonly string[],
  options: Options,
): Options {
  return {
    ...options,
    caller: {
      ...options.caller,
      grants: options.caller.grants.filter((grant) => grants.includes(grant)),
    },
  };
}

export function limitedToolOperations<
  Q extends CanopyQueryDefinitionMap,
  I extends CanopyInstructionDefinitionMap,
>(
  row: OperationRow,
  target: () => Pick<CanopyDispatcher<Q, I>, 'query' | 'instruction'>,
): Pick<CanopyDispatcher<Q, I>, 'query' | 'instruction'> {
  const grantsOf = (name: string): readonly string[] | undefined =>
    Object.prototype.hasOwnProperty.call(row, name) ? row[name] : undefined;
  return {
    query: (name, params, options) => {
      const grants = grantsOf(name);
      return grants === undefined
        ? Promise.reject(new CanopyToolOperationRefusedError(name))
        : target().query(name, params, narrowed(grants, options));
    },
    instruction: (name, params, options) => {
      const grants = grantsOf(name);
      return grants === undefined
        ? Promise.reject(new CanopyToolOperationRefusedError(name))
        : target().instruction(name, params, narrowed(grants, options));
    },
  };
}
