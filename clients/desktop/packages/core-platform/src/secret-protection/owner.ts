import type {
  PlatformSecretProtectionServices,
  PlatformSecureFileServices,
} from '@canopy/core-runtime';
import {
  createNativeArtifactAuthorizer,
  type NativeArtifactPreparationOptions,
} from './authorization';
import { compiledNativeArtifactCatalog } from './catalog';
import { createSecretProtectionServices } from './index';
import { createNativeProtectionLifetime } from './lifetime';
import {
  resolveSecretProtectionPolicy,
  resolveWindowsSecretProtectionPolicy,
  type SecretProtectionOptions,
} from './policy';
import { readSecretProtectionSelection } from './selection';
import {
  hasServerSecretProtection,
  serverSecretProtectionFactory,
} from './server';

/** Closed load-failure reasons; a missing catalog or absent member is not one. */
export type SecretProtectionLoadFailure =
  | 'identity_mismatch'
  | 'prepare_failed'
  | 'aborted'
  | 'owner_failed';

export interface NativeSecretProtectionOwner {
  readonly services: Promise<PlatformSecretProtectionServices | null>;
  /** Why a present native member did not load; null when none was expected. */
  readonly failure: Promise<SecretProtectionLoadFailure | null>;
  closeAdmission(): void;
  drain(signal: AbortSignal): Promise<boolean>;
}

interface Loaded {
  readonly services: PlatformSecretProtectionServices | null;
  readonly failure: SecretProtectionLoadFailure | null;
}

type ProtectionLifetime = ReturnType<typeof createNativeProtectionLifetime>;

/** Admits calls only while the owner is open, and tracks them for drain. */
function ownedServices(
  raw: PlatformSecretProtectionServices,
  work: ProtectionLifetime,
): PlatformSecretProtectionServices {
  async function dispatch<T>(
    caller: AbortSignal,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    work.admit();
    const signal = AbortSignal.any([caller, work.signal]);
    return work.track(() => call(signal));
  }
  return {
    backend: raw.backend,
    status: (options) =>
      dispatch(options.signal, (signal) => raw.status({ signal })),
    readKeySlot: (slot, options) =>
      dispatch(options.signal, async (signal) => {
        const result = await raw.readKeySlot(slot, { ...options, signal });
        if (signal.aborted) {
          // An abandoned probe's consumer may settle before its discard tail.
          if (result.kind === 'present') result.material.fill(0);
          signal.throwIfAborted();
        }
        return result;
      }),
    writeKeySlot: (slot, material, options) =>
      dispatch(options.signal, (signal) =>
        raw.writeKeySlot(slot, material, { ...options, signal }),
      ),
    deleteKeySlot: (slot, options) =>
      dispatch(options.signal, (signal) =>
        raw.deleteKeySlot(slot, { ...options, signal }),
      ),
  };
}

/** Trusted host composition only. Identity errors precede artifact containment. */
export function createNativeSecretProtectionOwner(
  options: SecretProtectionOptions & NativeArtifactPreparationOptions,
): NativeSecretProtectionOwner {
  if (options.os === 'win32') resolveWindowsSecretProtectionPolicy(options);
  else resolveSecretProtectionPolicy(options);
  const work = createNativeProtectionLifetime();
  const authorizer = createNativeArtifactAuthorizer(options);
  let cleanup: Promise<void> | undefined;
  const closeAdmission = (): void => {
    work.closeAdmission();
    authorizer.invalidate();
  };
  const failed = (failure: SecretProtectionLoadFailure): Loaded => ({
    services: null,
    failure,
  });
  const loaded = work
    .track(async (): Promise<Loaded> => {
      const catalog = compiledNativeArtifactCatalog();
      if (!catalog || catalog.member.state !== 'present')
        return { services: null, failure: null };
      if (
        catalog.brandId !== options.brandId ||
        catalog.build !== options.build
      )
        return failed('identity_mismatch');
      await authorizer.reap();
      if (work.signal.aborted) return failed('aborted');
      const preparedNative = await authorizer.prepare();
      if (work.signal.aborted) return failed('aborted');
      if (!preparedNative) return failed('prepare_failed');
      const raw = createSecretProtectionServices(
        { ...options, preparedNative },
        work,
      );
      return { services: ownedServices(raw, work), failure: null };
    })
    .catch((): Loaded => failed('owner_failed'));
  return {
    services: loaded.then(({ services }) => services),
    failure: loaded.then(({ failure }) => failure),
    closeAdmission,
    drain(signal): Promise<boolean> {
      closeAdmission();
      cleanup ??= work.track(async () => {
        try {
          await authorizer.dispose();
        } catch {
          work.refuseConfirmation();
        }
      });
      // Disposal and preparation remain tracked even if the deadline wins.
      void cleanup.catch(() => undefined);
      return work.drain(signal);
    },
  };
}

export type SecretProtectionOwnerOptions = SecretProtectionOptions &
  NativeArtifactPreparationOptions & {
    /** The vault's secure root: it holds the selection and any key file. */
    readonly secureDataRoot: string;
    readonly secureFiles: Pick<
      PlatformSecureFileServices,
      'permissions' | 'syncDirectory'
    >;
  };

/** Test seams only; production composition passes none. */
export interface SecretProtectionOwnerSeams {
  readonly native?: (
    options: SecretProtectionOptions & NativeArtifactPreparationOptions,
  ) => NativeSecretProtectionOwner;
}

/**
 * Trusted host composition only (CAN-10781). On an OS without a server
 * backend this is exactly the native owner, and nothing is read first.
 * Elsewhere it reads the install-time selection: none or `native` composes
 * the same native owner; a server choice composes that backend and never
 * loads the addon; an invalid selection fails closed, never to native.
 */
export function createSecretProtectionOwner(
  options: SecretProtectionOwnerOptions,
  seams: SecretProtectionOwnerSeams = {},
): NativeSecretProtectionOwner {
  const { secureDataRoot, ...nativeOptions } = options;
  const createNative = seams.native ?? createNativeSecretProtectionOwner;
  if (!hasServerSecretProtection(options.os))
    return createNative(nativeOptions);
  const policy = resolveSecretProtectionPolicy(options);
  const work = createNativeProtectionLifetime();
  let native: NativeSecretProtectionOwner | undefined;
  const failed = (failure: SecretProtectionLoadFailure): Loaded => ({
    services: null,
    failure,
  });
  const decided = work
    .track(async (): Promise<Loaded | NativeSecretProtectionOwner> => {
      const selection = await readSecretProtectionSelection({
        os: options.os,
        secureDataRoot,
        secureFiles: options.secureFiles,
      });
      if (work.signal.aborted) return failed('aborted');
      if (selection.kind === 'invalid') return failed('owner_failed');
      if (selection.kind === 'default' || selection.choice === 'native') {
        native = createNative(nativeOptions);
        return native;
      }
      const factory = serverSecretProtectionFactory(
        options.os,
        selection.choice,
      );
      if (!factory) return failed('owner_failed');
      const raw = factory({
        secureDataRoot,
        namespace:
          options.authorityId === undefined ? undefined : policy.namespace,
        secureFiles: options.secureFiles,
      });
      return { services: ownedServices(raw, work), failure: null };
    })
    .catch((): Loaded => failed('owner_failed'));
  const closeAdmission = (): void => {
    work.closeAdmission();
    native?.closeAdmission();
  };
  return {
    services: decided.then((owner) => owner.services),
    failure: decided.then((owner) => owner.failure),
    closeAdmission,
    async drain(signal): Promise<boolean> {
      closeAdmission();
      // The decision is tracked, so `native` is settled once this drains.
      const own = await work.drain(signal);
      const delegated = native ? await native.drain(signal) : true;
      return own && delegated;
    },
  };
}
