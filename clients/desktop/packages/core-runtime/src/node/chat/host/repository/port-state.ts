import { emptyChatInstallSlot, type ChatInstallSlot } from '../../install-slot';
import type { RepositoryPort } from './port';

export const repositoryPortState: ChatInstallSlot<RepositoryPort> =
  emptyChatInstallSlot<RepositoryPort>();
