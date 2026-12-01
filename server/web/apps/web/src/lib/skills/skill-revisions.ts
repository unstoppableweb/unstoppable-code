import { createTwoFilesPatch } from 'diff';
import { hashRawSkill } from '@/lib/skills/skill-parser';

export function buildSkillDiffPatch(args: {
  oldRawSkill: string;
  newRawSkill: string;
}): string {
  if (args.oldRawSkill === args.newRawSkill) {
    return '';
  }

  return createTwoFilesPatch(
    'old-SKILL.md',
    'new-SKILL.md',
    args.oldRawSkill,
    args.newRawSkill,
    '',
    '',
  );
}

export function buildSkillRevisionCreateData(args: {
  skillId: number;
  savedByUser: { id: number };
  action: 'CREATE' | 'UPDATE';
  oldRawSkill: string | null;
  newRawSkill: string;
}) {
  return {
    skillId: args.skillId,
    savedByUserId: args.savedByUser.id,
    action: args.action,
    diffPatch:
      args.oldRawSkill == null
        ? null
        : buildSkillDiffPatch({
            oldRawSkill: args.oldRawSkill,
            newRawSkill: args.newRawSkill,
          }),
    oldRawSkillHash:
      args.oldRawSkill == null ? null : hashRawSkill(args.oldRawSkill),
    newRawSkillHash: hashRawSkill(args.newRawSkill),
  };
}
