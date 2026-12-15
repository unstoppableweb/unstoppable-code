import { getProviderForModel } from '@canopy/desktop-shared/types';
import { configureSearchIndexer } from '@canopy/core-runtime/node/chat/search/indexer';

configureSearchIndexer({ getProviderForModel });
export * from '@canopy/core-runtime/node/chat/search/indexer';
