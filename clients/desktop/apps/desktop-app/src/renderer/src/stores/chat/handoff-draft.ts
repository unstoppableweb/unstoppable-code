import type { Descendant } from 'slate';

/**
 * A new chat's composer draft carrying a summary of an earlier chat, for the
 * user to review before sending.
 */
export function sessionHandoffDraft(summary: string): Descendant[] {
  return [
    {
      type: 'paragraph',
      children: [
        {
          text: `[SESSION HANDOFF]

This is a continuation of a previous chat session. Below is a summary of what was discussed. Use this context to continue seamlessly.

---
${summary}
---`,
        },
      ],
    },
  ];
}
