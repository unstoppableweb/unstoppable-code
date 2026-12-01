import { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';
import type { AgentActionCatalogEntry } from '../../catalog/types';
import type { AgentActionFamilyJsonSchema } from '../../surface/family';

export function sharedArtifactActionCatalog(): readonly AgentActionCatalogEntry[] {
  return [
    {
      type: 'shared_artifact.republish',
      category: 'sharing',
      summary:
        'Publish new content to the shared artifact this automation run was given. Works only in a run of a local automation that was set up to keep that artifact updated; anywhere else it answers grantRequired. The link stays the same and viewers see the update as made by the automation.',
      fields: [
        {
          name: 'source',
          type: 'object',
          required: true,
          description:
            '{ type: "visual", visualId } for a vis_ id ShowVisual returned in this chat, or { type: "file", path } for an HTML, Markdown, image (PNG, JPEG, GIF, WebP, SVG) or PDF file in this workspace, or a folder with index.html for a site. It must be the same kind as the artifact: a site takes a folder, every other kind a file.',
        },
        {
          name: 'artifactId',
          type: 'string',
          required: false,
          description:
            "Optional. The run's artifact is used when omitted; any other id answers grantRequired.",
        },
      ],
      example: {
        type: 'shared_artifact.republish',
        source: { type: 'file', path: 'reports/weekly.html' },
      },
      keywords: [
        'share',
        'shared artifact',
        'artifact',
        'republish',
        'update',
        'publish',
        'automation',
        'report',
        'site',
      ],
      notes: [
        'Result status published: a new revision is live. Status unchanged: the content equals the latest revision, so nothing was published.',
        'Error grantRequired: this call holds no grant for that artifact; nothing was read or sent. publicationDisabled: publishing is turned off on the server for now, which is not a problem with this automation.',
        'Any failure leaves the last published revision in place. A site refusal names its reason (such as moduleImport or referenceNotFound) and the page that failed.',
        SHARED_ARTIFACT_SITE_GUIDANCE,
      ],
    },
  ];
}

export const sharedArtifactDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  properties: {
    artifactId: {
      type: 'string',
      description:
        "For shared_artifact.republish: optional; must equal the run's artifact.",
    },
    source: {
      type: 'object',
      description:
        'For shared_artifact.republish: { type: "visual", visualId } or { type: "file", path } (a file, or a site folder).',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: { type: 'string', enum: ['visual', 'file'] },
        visualId: { type: 'string', minLength: 1, maxLength: 4096 },
        path: { type: 'string', minLength: 1, maxLength: 4096 },
      },
    },
  },
  allOf: [
    {
      if: { properties: { type: { const: 'shared_artifact.republish' } } },
      then: { required: ['source'] },
    },
  ],
};
