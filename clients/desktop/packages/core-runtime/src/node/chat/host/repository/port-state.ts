import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { RepositoryPort } from './port';

/** The one installed repository port, shared by the port and its test-only reset. */
export const repositoryPortState: ChatInstallSlot<RepositoryPort> =
  emptyChatInstallSlot<RepositoryPort>();
