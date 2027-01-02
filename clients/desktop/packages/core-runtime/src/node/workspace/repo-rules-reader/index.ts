import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import type { RepoRulesCheckoutReader } from '../repo-rules';
import {
  discoverRules,
  missingCheckouts,
  readSessionRules,
  type RepoRulesFileListing,
} from './discovery';
import { editorSetupPresence } from './presence';

export {
  isRulePath,
  missingCheckouts,
  readSessionRules,
  type RepoCheckout,
  type RepoRulesFileListing,
  type RulesRead,
} from './discovery';
export { readTrackedPaths } from './eligibility';
export { editorSetupPresence } from './presence';

export function createRepoRulesCheckoutReader(
  listing: RepoRulesFileListing,
  os: PlatformOperatingSystem,
): RepoRulesCheckoutReader {
  return {
    scan: (repos) => discoverRules(repos, listing),
    readSession: (repos, nestedDirectories) =>
      readSessionRules(repos, nestedDirectories, os),
    missingCheckouts,
    presence: editorSetupPresence,
  };
}
