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

/*
 * The desktop runtime as main composes it, for goldens that drive the Settings
 * credential validate projections (CAN-8608): the real `core.integration`
 * registration and desktop host, installed as main's runtime so callers
 * without an IPC event (App Advisor) reach it too.
 */

/** A renderer's caller; each projection replaces the grants with its own. */
export const DESKTOP_IPC_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

/** One `core.integration.credential.validate` dispatch and how it settled. */
export interface CredentialValidateRecord {
  readonly credentialKind: CoreIntegrationCredentialValidateParams['credentialKind'];
  /** Whether the params carried a secret; never the secret itself. */
  readonly secretProvided: boolean;
  readonly grants: readonly string[];
  readonly settled:
    | { readonly result: CoreIntegrationCredentialValidateResult }
    | {
        readonly error: CanopyErrorPayload;
        /** The host error the legacy channel surfaces, by class and message. */
        readonly runtimeCause: string | null;
      };
}

function describeCause(cause: unknown): string | null {
  if (cause === undefined) return null;
  return cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : typeof cause;
}

/**
 * Forwards to `inner` and records every validate dispatch's settlement, and
 * each rejection as thrown, stacks and causes included, in `thrown`.
 */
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
  /** The Settings handlers' runtime: the recording dispatcher and caller. */
  readonly settings: {
    readonly dispatcher: CoreIntegrationDispatcher;
    readonly resolveCaller: () => CanopyCallerDescriptor;
  };
  /** The unrecorded desktop dispatcher, for direct canonical calls. */
  readonly dispatcher: CoreIntegrationDispatcher;
  readonly validations: CredentialValidateRecord[];
  /** The validate rejections as thrown, for the redaction scans. */
  readonly rejections: unknown[];
  close(): Promise<void>;
}

/**
 * Composes the desktop runtime and installs it as main's. Imported on first
 * use, after the caller's module mocks, as main loads it.
 */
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
