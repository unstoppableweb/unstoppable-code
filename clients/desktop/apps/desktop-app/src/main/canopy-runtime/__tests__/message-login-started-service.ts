import type * as MessageLoginModule from '../daemon-message-login';

const NEVER_STARTED = 'Workspace records startup is not available.';
const TIMED_OUT_IN_A_CLOCK_JUMP = 'Core startup timed out.';
const NO_SERVICE = [NEVER_STARTED, TIMED_OUT_IN_A_CLOCK_JUMP];

const STARTED: MessageLoginModule.MessageLoginService = {
  runtime: {},
  manifest: { schemaRevisions: new Map() },
};

export function messageLoginWithStartedService(
  actual: typeof MessageLoginModule,
): typeof MessageLoginModule {
  return {
    ...actual,
    messageLogin: (service) =>
      actual.messageLogin(service).catch((error: unknown) => {
        if (error instanceof Error && NO_SERVICE.includes(error.message))
          return actual.messageLogin(STARTED);
        throw error;
      }),
  };
}
