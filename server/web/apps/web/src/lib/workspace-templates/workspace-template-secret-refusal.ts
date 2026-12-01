import type { SharedWorkspaceTemplateDocument } from '@canopy/protocol';
import {
  SHARED_SKILL_SECRET_DETECTED_CODE,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
} from '@canopy/protocol/skills';
import { WorkspaceTemplateServiceError } from './workspace-template-core';

// The curated seed bundles this module, so it may import only what the
// Dockerfile's seed-bundle stage copies (CAN-7366).

/**
 * A publication refused because an inline skill looks like it holds a secret
 * (CAN-7325). The body matches the skill service's refusal: the skill, file
 * and rule, never the matched text.
 */
export class WorkspaceTemplateSecretRefusalError extends WorkspaceTemplateServiceError {
  constructor(readonly body: Record<string, string>) {
    super(422, body.error);
    this.name = 'WorkspaceTemplateSecretRefusalError';
  }
}

/**
 * The refusal for publishing a template whose inline skill looks like it
 * holds a secret, or null. The publisher can edit the skill, so the message
 * is the share one, not the installer's.
 */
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
