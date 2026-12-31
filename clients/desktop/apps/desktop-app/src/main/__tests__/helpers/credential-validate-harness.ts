import {
  CoreIntegrationCredentialValidateParamsSchema,
  CoreIntegrationSourceRepositoryStarParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreIntegrationCredentialValidateParams,
  type CoreIntegrationCredentialValidateResult,
  type CoreIntegrationSourceRepositoryStarParams,
  type CoreIntegrationSourceRepositoryStarResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import type { CoreIntegrationDispatcher } from '../../canopy-runtime/core-integration-adapter';

export const DESKTOP_IPC_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

export interface CredentialValidateRecord {
  readonly credentialKind: CoreIntegrationCredentialValidateParams['credentialKind'];
  readonly secretProvided: boolean;
  readonly grants: readonly string[];
  readonly settled:
    | { readonly result: CoreIntegrationCredentialValidateResult }
    | {
        readonly error: CanopyErrorPayload;
        readonly runtimeCause: string | null;
      };
}

function describeCause(cause: unknown): string | null {
  if (cause === undefined) return null;
  return cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : typeof cause;
}

export function recordCredentialValidations(
  inner: CoreIntegrationDispatcher,
  records: CredentialValidateRecord[],
  thrown: unknown[],
): CoreIntegrationDispatcher {
  function instruction(
    name: 'core.integration.sourceRepository.star',
    params: CoreIntegrationSourceRepositoryStarParams,
    options: CanopyInstructionOptions,
  ): Promise<CoreIntegrationSourceRepositoryStarResult>;
  function instruction(
    name: 'core.integration.credential.validate',
    params: CoreIntegrationCredentialValidateParams,
    options: CanopyInstructionOptions,
  ): Promise<CoreIntegrationCredentialValidateResult>;
  async function instruction(
    name: string,
    params: unknown,
    options: CanopyInstructionOptions,
  ): Promise<unknown> {
    if (name !== 'core.integration.credential.validate')
      return inner.instruction(
        'core.integration.sourceRepository.star',
        CoreIntegrationSourceRepositoryStarParamsSchema.parse(params),
        options,
      );
    const typed = CoreIntegrationCredentialValidateParamsSchema.parse(params);
    const base = {
      credentialKind: typed.credentialKind,
      secretProvided: typed.secret !== undefined,
      grants: options.caller.grants,
    };
    try {
      const result = await inner.instruction(name, typed, options);
      records.push({ ...base, settled: { result } });
      return result;
    } catch (error) {
      thrown.push(error);
      if (error instanceof CanopyOperationError)
        records.push({
          ...base,
          settled: {
            error: error.payload,
            runtimeCause: describeCause(error.runtimeCause),
          },
        });
      throw error;
    }
  }
  return { query: inner.query.bind(inner), instruction };
}

export interface DesktopCredentialRuntime {
  readonly settings: {
    readonly dispatcher: CoreIntegrationDispatcher;
    readonly resolveCaller: () => CanopyCallerDescriptor;
  };
  readonly dispatcher: CoreIntegrationDispatcher;
  readonly validations: CredentialValidateRecord[];
  readonly rejections: unknown[];
  close(): Promise<void>;
}

export async function openDesktopCredentialRuntime(): Promise<DesktopCredentialRuntime> {
  const { createDesktopRuntime } =
    await import('../../canopy-runtime/desktop-runtime');
  const { setDesktopCanopyRuntime } =
    await import('../../canopy-runtime/desktop-runtime-access');
  const runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const validations: CredentialValidateRecord[] = [];
  const rejections: unknown[] = [];
  return {
    settings: {
      dispatcher: recordCredentialValidations(runtime, validations, rejections),
      resolveCaller: () => DESKTOP_IPC_CALLER,
    },
    dispatcher: runtime,
    validations,
    rejections,
    close: async () => {
      setDesktopCanopyRuntime(null);
      await runtime.shutdown();
    },
  };
}
