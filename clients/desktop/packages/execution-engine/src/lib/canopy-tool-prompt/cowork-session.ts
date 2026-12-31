import { BRAND } from '@canopy/brand/current';

export function buildCoworkFolderPrompt(): string {
  const managedDirName = BRAND.storage.projectConfigDirNames[0];
  return `This folder is a ${BRAND.displayName} cowork project. It contains:
- ${managedDirName}/notes for durable notes
- ${managedDirName}/prompts for reusable prompt snippets
- ${managedDirName}/attachments for user-provided files
Default to writing durable generated outputs directly into the folder root unless the user names a different location.

Write diagrams in Mermaid fenced blocks. Use the supported diagram families: flowchart/graph, sequence, class, state, entity relationship and Gantt. Styling support varies by family. Highlight nodes with classDef/class or style using only fill, stroke, color, stroke-width, stroke-dasharray and font-weight. Use hex, rgb or named colours for colour properties, numeric widths, space-separated dash patterns (stroke-dasharray:5 5), and supported font weights. Avoid click/link directives, HTML, images, icons, config blocks and url() values. Add a text cue such as “(pain point)” as well as colour so the meaning survives without highlighting.`;
}
