import type { SharedWorkspaceTemplateDocument } from '@canopy/protocol';
import {
  SHARED_SKILL_SECRET_DETECTED_CODE,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
} from '@canopy/protocol/skills';
import { WorkspaceTemplateServiceError } from './workspace-template-core';

export class WorkspaceTemplateSecretRefusalError extends WorkspaceTemplateServiceError {
  constructor(readonly body: Record<string, string>) {
    super(422, body.error);
    this.name = 'WorkspaceTemplateSecretRefusalError';
  }
}

export function templatePublicationSecretRefusal(
  document: SharedWorkspaceTemplateDocument,
): WorkspaceTemplateSecretRefusalError | null {
  for (const customSkill of document.customSkills) {
    const finding = scanSharedSkillForSecrets({
      skillName: customSkill.name,
      files: [{ path: 'SKILL.md', text: customSkill.rawSkill }],
    });
    if (finding === null) continue;
    const message = sharedSkillSecretMessage(finding);
    return new WorkspaceTemplateSecretRefusalError({
      error: message,
      code: SHARED_SKILL_SECRET_DETECTED_CODE,
      skillName: finding.skillName,
      file: finding.file,
      rule: finding.rule,
    });
  }
  return null;
}
