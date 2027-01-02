import type { PlatformServices } from '@canopy/core-runtime';
import type { CanopyOwnerHandover } from '@canopy/core-runtime/node';
import { ownerIsGone } from './lifetime-health';
import type { ServiceLastOwner } from './service-last-owner';

type Handover = Pick<CanopyOwnerHandover, 'state' | 'ownerProcessGone'>;

export interface ServiceAppOwner {
  owned(): Promise<boolean>;
  handoverComposed(handover: Handover | undefined): void;
}

export function createServiceAppOwner({
  startedByApp,
  lastOwner,
  inspectProcess,
}: {
  readonly startedByApp: boolean;
  readonly lastOwner: ServiceLastOwner;
  readonly inspectProcess: PlatformServices['supervision']['inspectProcess'];
}): ServiceAppOwner {
  let composed: { readonly handover: Handover | undefined } | undefined;
  return {
    async owned(): Promise<boolean> {
      if (startedByApp) return true;
      if (composed) {
        const { handover } = composed;
        return (
          handover !== undefined &&
          !ownerIsGone(handover, { neverHadOne: lastOwner.kind === 'none' })
        );
      }
      if (lastOwner.kind !== 'process') return lastOwner.kind === 'unknown';
      const { pid, startIdentity } = lastOwner.process;
      const seen = await inspectProcess({ pid });
      return seen.state === 'running'
        ? seen.startIdentity === startIdentity
        : seen.state !== 'absent';
    },
    handoverComposed(handover): void {
      composed = { handover };
    },
  };
}
