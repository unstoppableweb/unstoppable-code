import type { Octokit } from '@octokit/rest';
import type {
  GitHubBrokerClientFactory,
  GitHubBrokerClientHooks,
} from '@canopy/core-runtime/node/github/broker/broker';
import {
  isGitHubBrokerCredentialLease,
  type GitHubBrokerCredentialPort,
} from './credential-port';
import {
  GitHubBrokerCredentialResetError,
  GitHubBrokerError,
  githubErrorHeaders,
  githubErrorStatus,
} from '@canopy/core-runtime/node/github/broker/errors';
import {
  resolveOctokitBrokerClientOptions,
  type OctokitClientLog,
} from '../github-octokit-options';
import { loadOctokitConstructor } from '../github-octokit-loader';
import { logMainProcessWarn } from '../main-process-logging';

const OCTOKIT_LOG: OctokitClientLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message) => logMainProcessWarn(`[github] ${message}`),
  error: (message) => logMainProcessWarn(`[github] ${message}`),
};

type OctokitRequest = Octokit['request'];
type OctokitEndpoint = Required<
  ReturnType<OctokitRequest['endpoint']['merge']>
>;

export function createGitHubBrokerClientFactory(
  credentialPort: GitHubBrokerCredentialPort,
): GitHubBrokerClientFactory<Octokit> {
  return {
    create(hooks) {
      const OctokitConstructor = loadOctokitConstructor();
      const octokit = new OctokitConstructor(
        resolveOctokitBrokerClientOptions(
          () => leaseAuthentication(credentialPort, hooks),
          OCTOKIT_LOG,
        ),
      );
      octokit.hook?.wrap('request', async (request, requestOptions) => {
        if (!hooks.attempt()) return request(requestOptions);
        try {
          const response = await request(requestOptions);
          hooks.observe(response.status, response.headers);
          return response;
        } catch (error) {
          const status = githubErrorStatus(error);
          if (status !== undefined) {
            hooks.observe(status, githubErrorHeaders(error));
          }
          throw error;
        }
      });
      return octokit;
    },
  };
}

function leaseAuthentication(
  credentialPort: GitHubBrokerCredentialPort,
  hooks: GitHubBrokerClientHooks,
): unknown {
  const hook = async (
    request: OctokitRequest,
    options: OctokitEndpoint,
  ): ReturnType<OctokitRequest> => {
    const attempt = hooks.attempt();
    if (!attempt) {
      throw new GitHubBrokerError(
        'not_authenticated',
        'GitHub requests are authorized only inside a broker attempt.',
      );
    }
    const { lease } = attempt;
    if (!isGitHubBrokerCredentialLease(lease)) {
      throw new GitHubBrokerError(
        'not_authenticated',
        'The GitHub credential lease was not issued by the credential port.',
      );
    }
    const endpoint = request.endpoint.merge(options);
    endpoint.request = { ...endpoint.request, signal: attempt.signal };
    attempt.signal.throwIfAborted();
    const authorization = await credentialPort.authorize(lease);
    attempt.signal.throwIfAborted();
    if (!attempt.isCurrent()) {
      throw new GitHubBrokerCredentialResetError('credential_reset');
    }
    credentialPort.assertLive(lease);
    endpoint.headers.authorization = authorization;
    try {
      return await request(endpoint);
    } finally {
      delete endpoint.headers.authorization;
    }
  };
  return Object.assign(
    (): Promise<{ type: 'lease' }> => Promise.resolve({ type: 'lease' }),
    { hook },
  );
}
