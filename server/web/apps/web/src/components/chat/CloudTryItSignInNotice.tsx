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
  onPrepareSignIn: (activation?: { newTab: boolean }) => void;
  onRetryContinuation: () => void;
  /**
   * The existing chat's setup step (CAN-4451). The New Task handoff never
   * passes it, so a staged replacement draft is never offered Authorize.
   */
  setup?: CloudTryItSetupPort;
}

/**
 * The guest Try it sign-in notice on a cloud chat's composer (CAN-4396),
 * loaded on demand: the chat page resolves the gate and mounts this only
 * when it shows. Both links save the continuation before the browser leaves.
 */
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
  onPrepareSignIn,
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
      signIn={{ href: gate.signInHref, onActivate: onPrepareSignIn }}
      createAccount={{
        href: gate.createAccountHref,
        onActivate: onPrepareSignIn,
      }}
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
