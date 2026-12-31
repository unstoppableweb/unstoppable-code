import type { JSX } from 'react';
import {
  AccountSignInPanel,
  type AccountSignInHost,
} from '@canopy/ui-app/account-sign-in';
import { AuthProviderButton } from '@canopy/ui-shared/components';
import type { DesktopSignInOptions } from '@canopy/protocol/canopy-server/desktop-sign-in';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

/** A host that never settles, so the lab stays on the step it shows. */
const idleHost: AccountSignInHost = {
  runStep: () => new Promise(() => undefined),
  cancel: () => Promise.resolve(),
};

const ALL_METHODS: DesktopSignInOptions = {
  version: 1,
  providers: ['google', 'github', 'sso-server'],
  emailPassword: true,
  signUpClosed: false,
};

export function AuthProviderButtonSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Identity provider buttons"
      hint="Hover, press and focus each one; the disabled row is how they read while another login runs."
    >
      <SpecimenCell label="Leading (app)">
        <div className="flex w-72 flex-col gap-4">
          <AuthProviderButton provider="google" onClick={noop} />
          <AuthProviderButton provider="github" onClick={noop} />
          <AuthProviderButton provider="sso-server" onClick={noop} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Centered (marketing)">
        <div className="flex w-72 flex-col gap-4">
          <AuthProviderButton provider="google" onClick={noop} align="center" />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Disabled">
        <div className="flex w-72 flex-col gap-4">
          <AuthProviderButton provider="google" onClick={noop} disabled />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}

export function AccountSignInSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Account screen"
      hint="Every method a server offers, then email only, provider only, sign-up closed, and none. Click a provider to see the browser wait, Sign up for sign-up, Forgot password for reset."
    >
      <SpecimenCell label="All methods" wide>
        <div className="w-96">
          <AccountSignInPanel options={ALL_METHODS} host={idleHost} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Email only, sign-up closed">
        <div className="w-96">
          <AccountSignInPanel
            options={{ ...ALL_METHODS, providers: [], signUpClosed: true }}
            host={idleHost}
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Single sign-on only">
        <div className="w-96">
          <AccountSignInPanel
            options={{
              ...ALL_METHODS,
              providers: ['sso-server'],
              emailPassword: false,
            }}
            host={idleHost}
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="No method set up">
        <div className="w-96">
          <AccountSignInPanel
            options={{ ...ALL_METHODS, providers: [], emailPassword: false }}
            host={idleHost}
          />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Disabled (no secure storage)">
        <div className="w-96">
          <AccountSignInPanel options={ALL_METHODS} host={idleHost} disabled />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}
