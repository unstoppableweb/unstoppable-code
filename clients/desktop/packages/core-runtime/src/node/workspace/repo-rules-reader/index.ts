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

/*
 * The checkout reader behind `core.workspace.repoRules.*` (CAN-9912): rule
 * discovery for a review, the bounded session read new chats run, the
 * missing-checkout check and Settings' metadata-only presence hint. It reads
 * only the authorized roots it is given.
 */

/**
 * The full reader; `listing` supplies a scan's candidate paths and `os` is
 * the host's operating system, resolved at the platform boundary.
 */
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
