/**
 * Binds the core-runtime `<data>/skills` store (CAN-10017 B' PR2) to
 * Electron main: data root, platform, brand, logging, atomic writes and the
 * GitHub reads the lock and installer use. Main stays the only writer; the
 * core runs in this process. Every port resolves its module at call time, so
 * tests can stub these dependencies after binding. For calls between moved
 * modules, spy on the core-runtime export the service imports. Main's
 * re-export shims only intercept callers in main. The service's own ports
 * are bound by ./skill-service-host.
 */
import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import * as atomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import {
  configureSkillStoreHost,
  type SkillStoreHostPorts,
} from '@canopy/core-runtime/node/catalog/skill-store/host';
import * as skillNames from '@canopy/desktop-shared/skill-name';
import * as frontmatter from '../lib/frontmatter';
import * as fsUtils from '../lib/fs-utils';
import * as http from '../lib/http';
import * as logging from '../lib/main-process-logging';
import * as paths from '../lib/paths';
import * as configPaths from '../pipelines/config-paths';
import * as discovery from './skill-discovery';
import * as sourceParser from './source-parser';

/** The store ports; ./skill-service-host binds the rest. */
export type SkillStoreHostPortName =
  | 'dataDir'
  | 'platform'
  | 'brand'
  | 'bundledSkillsDir'
  | 'bundledSkillDir'
  | 'logWarn'
  | 'writeFileAtomically'
  | 'writeFileAtomicallySync'
  | 'syncDirectory'
  | 'syncTreeDurably'
  | 'httpsGetBuffer'
  | 'parseFrontmatter'
  | 'parseFrontmatterAndBody'
  | 'safeReadText'
  | 'parseGitHubSource'
  | 'getCustomSkillNameValidationError'
  | 'getSkillFilePathValidationError'
  | 'getGitHubToken'
  | 'fetchGitHubTree'
  | 'discoverSkillsFromGitHub';

const skillStoreHostPorts: Pick<SkillStoreHostPorts, SkillStoreHostPortName> = {
  dataDir: () => paths.getDataDir(),
  platform: () => hostOperatingSystem(),
  brand: () => BRAND,
  bundledSkillsDir: () => configPaths.getBundledSkillsDir(),
  bundledSkillDir: (name) => configPaths.getBundledSkillDir(name),
  logWarn: (message, context) => logging.logMainProcessWarn(message, context),
  writeFileAtomically: (target, data, options) =>
    atomicFile.writeFileAtomically(target, data, options),
  writeFileAtomicallySync: (target, data, options) =>
    atomicFile.writeFileAtomicallySync(target, data, options),
  syncDirectory: (directory) => atomicFile.syncDirectory(directory),
  syncTreeDurably: (root) => atomicFile.syncTreeDurably(root),
  httpsGetBuffer: (url, options) => http.httpsGetBuffer(url, options),
  parseFrontmatter: (content) => frontmatter.parseFrontmatter(content),
  parseFrontmatterAndBody: (raw) => frontmatter.parseFrontmatterAndBody(raw),
  safeReadText: (filePath) => fsUtils.safeReadText(filePath),
  parseGitHubSource: (input) => sourceParser.parseGitHubSource(input),
  getCustomSkillNameValidationError: (name) =>
    skillNames.getCustomSkillNameValidationError(name),
  getSkillFilePathValidationError: (filePath) =>
    skillNames.getSkillFilePathValidationError(filePath),
  getGitHubToken: () => discovery.getGitHubToken(),
  fetchGitHubTree: (owner, repo, token, branch, signal) =>
    discovery.fetchGitHubTree(owner, repo, token, branch, signal),
  discoverSkillsFromGitHub: (owner, repo, branch, subPath, signal) =>
    discovery.discoverSkillsFromGitHub(owner, repo, branch, subPath, signal),
};

configureSkillStoreHost(skillStoreHostPorts);
