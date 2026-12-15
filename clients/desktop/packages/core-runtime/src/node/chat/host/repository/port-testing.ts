import { clearChatInstallSlot } from '../../install-slot';
import { repositoryPortState } from './port-state';

export function resetRepositoryPortForTests(): void {
  clearChatInstallSlot(repositoryPortState);
}
