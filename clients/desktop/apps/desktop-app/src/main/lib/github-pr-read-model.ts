import { setGitHubBrokerProvider } from '@canopy/desktop-shared/node/github/broker-host';
import { getGitHubBroker } from './github-broker';

setGitHubBrokerProvider(getGitHubBroker);

export * from '@canopy/desktop-shared/node/github/github-pr-read-model';
