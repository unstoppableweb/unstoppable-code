import { setGitHubBrokerProvider } from '@canopy/desktop-shared/node/github/broker-host';
import { getGitHubBroker } from './index';

setGitHubBrokerProvider(getGitHubBroker);

export * from '@canopy/desktop-shared/node/github/pull-requests';
