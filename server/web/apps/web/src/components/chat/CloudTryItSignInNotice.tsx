'use client';

import type { JSX } from 'react';
import { TryItSignInNotice } from '@canopy/ui-shared/components';
import type { CloudTryItGate } from './use-try-it-sign-in-continuation';
import {
  useCloudTryItSetup,
  type CloudTryItSetupPort,
} from './use-cloud-try-it-setup';

interface CloudTryItSignInNoticeProps {
  gate: CloudTryItGate;
  onRetryContinuation: () => void;
  setup?: CloudTryItSetupPort;
}

export function CloudTryItSignInNotice(
  props: CloudTryItSignInNoticeProps,
): JSX.Element | null {
  const { gate, setup } = props;
  if (setup && gate.setup) {
    return (
      <CloudTryItSetupNotice {...props} setup={setup} state={gate.setup} />
    );
  }
  return <BaseNotice {...props} />;
}

function BaseNotice({
  gate,
  onRetryContinuation,
}: CloudTryItSignInNoticeProps): JSX.Element | null {
  return (
    <TryItSignInNotice
      continuation="select"
      state={gate.state}
      capabilityName={gate.capability.name}
      promptSaved={gate.promptSaved}
      retry={gate.retry}
      errorMessage={gate.errorMessage}
      onRetryContinuation={onRetryContinuation}
    />
  );
}

function CloudTryItSetupNotice({
  gate,
  setup: port,
  state,
}: CloudTryItSignInNoticeProps & {
  setup: CloudTryItSetupPort;
  state: NonNullable<CloudTryItGate['setup']>;
}): JSX.Element | null {
  const setup = useCloudTryItSetup({
    chatExternalId: state.chatExternalId,
    capability: gate.capability,
    state,
    port,
  });
  return (
    <TryItSignInNotice
      continuation="select"
      state={gate.state}
      capabilityName={gate.capability.name}
      promptSaved={gate.promptSaved}
      retry={gate.retry}
      {...(setup.errorMessage === undefined
        ? {}
        : { errorMessage: setup.errorMessage })}
      {...(setup.setup ? { setup: setup.setup } : {})}
      disabled={setup.loading}
    />
  );
}
