import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { sendToAllWindows } from '../lib/window-send';

export function notifyRenderersSkillsChanged(): void {
  sendToAllWindows(SKILLS_CHANNELS.CHANGED);
}
