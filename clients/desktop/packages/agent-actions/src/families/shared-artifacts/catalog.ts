import { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';
import type { AgentActionCatalogEntry } from '../../catalog/types';
import type { AgentActionFamilyJsonSchema } from '../../surface/family';

export function sharedArtifactActionCatalog(): readonly AgentActionCatalogEntry[] {
  return [
    {
      type: 'shared_artifact.republish',
      category: 'sharing',
      summary:
        'Publish new content to the shared artifact this scheduled run was given. Works only in a run of a local schedule that was set up to keep that artifact updated; anywhere else it answers grantRequired. The link stays the same and viewers see the update as made by the schedule.',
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
        'Error grantRequired: this call holds no grant for that artifact; nothing was read or sent. publicationDisabled: publishing is turned off on the server for now, which is not a problem with this schedule.',
        'Any failure leaves the last published revision in place. A site refusal names its reason (such as moduleImport or referenceNotFound) and the page that failed.',
        SHARED_ARTIFACT_SITE_GUIDANCE,
      ],
    },
    {
      type: 'shared_artifact.publish',
      category: 'sharing',
      summary:
        'Publish a visual you showed or a workspace file or site folder as a shared artifact link, for the audience the person chose, with no dialog. The first publish of a source creates the artifact; publishing the same source again updates its content and, when given, its access, and keeps the link. Answers the link.',
      fields: [
        {
          name: 'source',
          type: 'object',
          required: true,
          description:
            '{ type: "visual", visualId } for a vis_ id ShowVisual returned in this chat, { type: "file", path } for an HTML, Markdown, image (PNG, JPEG, GIF, WebP, SVG) or PDF file in this workspace, or a folder with index.html for a site, or { type: "localPort", port } for an app this workspace runs on a local port, shared as a live artifact. Add artifactId to the localPort source to point an existing live artifact at a new port; its link stays the same.',
        },
        {
          name: 'audience',
          type: 'object',
          required: false,
          description:
            'Who can open it: { scope: "private" } (only the person), { scope: "team", teamId } or { scope: "organization", organizationId }, with ids from shared_artifact.list_audiences. Required for a new artifact; omitted keeps an existing one\'s audience.',
        },
        {
          name: 'public',
          type: 'boolean',
          required: false,
          description:
            'true turns on the anyone-with-the-link URL, false turns it off; omitted keeps it as it is (off for a new artifact), except that audience { scope: "private" } turns an existing link off. Set it only when the person asked for a public link.',
        },
        {
          name: 'title',
          type: 'string',
          required: false,
          description:
            "The artifact's title for a new artifact (an HTML page's <title> or the file name when omitted). An existing artifact keeps its title.",
        },
      ],
      example: {
        type: 'shared_artifact.publish',
        source: { type: 'file', path: 'reports/ci-cost.html' },
        title: 'CI cost report',
        audience: {
          scope: 'organization',
          organizationId: '00000000-0000-4000-8000-000000000000',
        },
      },
      keywords: [
        'share',
        'shared artifact',
        'artifact',
        'publish',
        'link',
        'public',
        'team',
        'organization',
        'report',
        'dashboard',
        'site',
      ],
      notes: [
        'Before the first publish of a source, ask the person who should be able to open it: only them, one of their teams, their organization, and whether anyone with the link may. Never pick an audience or turn on a public link they did not ask for. In a Slack conversation, ask in the thread.',
        'Result status created, updated or unchanged, with artifactId, url, revisionNumber and access (private, team, organization or public). Give the person the url.',
        'To keep it updated on a schedule, bind the schedule with automation.create or automation.update artifactRepublish: { artifactId }, and have each run call shared_artifact.republish with the same source.',
        'Live artifact ({ type: "localPort", port }): viewers use the running app itself, every feature it has, for as long as it runs on this computer; when it stops they see it offline and the same link works again when it comes back. Share only an app this workspace started; result live.connected says whether viewers reach it now. If the app comes back on another port, call again with { type: "localPort", port, artifactId }. Errors notListening: start the app first; portNotInWorkspace: the port belongs to something outside this workspace; liveArtifactsDisabled; tooManyLiveArtifacts: unshare one first.',
        'Error audienceRequired: ask the person and call again with audience. publicSharingDisabled: the content was published but the organization does not allow public links. A refusal that carries result.url means the artifact exists; result.contentPublished true means the new content is live and only the access change failed.',
        SHARED_ARTIFACT_SITE_GUIDANCE,
      ],
    },
    {
      type: 'shared_artifact.list_audiences',
      category: 'sharing',
      summary:
        'List the teams and organizations the signed-in person can share an artifact with, to ask them who should see it before shared_artifact.publish.',
      fields: [],
      example: { type: 'shared_artifact.list_audiences' },
      keywords: [
        'share',
        'shared artifact',
        'audience',
        'team',
        'organization',
        'who can see',
      ],
      notes: [
        'Each audience has scope (team or organization), id and name; a team also names its organization. Only the person (scope private) is always available and is not listed.',
        'Result truncated true: the account has more teams or organizations than one list holds. If the one the person wants is missing, ask them for its name.',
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
    audience: {
      type: 'object',
      description:
        'For shared_artifact.publish: { scope: "private" }, { scope: "team", teamId } or { scope: "organization", organizationId }. Required for a new artifact; ask the person first.',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        scope: { type: 'string', enum: ['private', 'team', 'organization'] },
        teamId: { type: 'string' },
        organizationId: { type: 'string' },
      },
    },
    public: {
      type: 'boolean',
      description:
        'For shared_artifact.publish: turn the anyone-with-the-link URL on (true) or off (false); omitted keeps it.',
    },
    source: {
      type: 'object',
      description:
        'For shared_artifact.republish and shared_artifact.publish: { type: "visual", visualId } or { type: "file", path } (a file, or a site folder). shared_artifact.publish also takes { type: "localPort", port, artifactId? }: an app this workspace runs on a local port, as a live artifact.',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: { type: 'string', enum: ['visual', 'file', 'localPort'] },
        visualId: { type: 'string', minLength: 1, maxLength: 4096 },
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        artifactId: { type: 'string', format: 'uuid' },
      },
    },
  },
  allOf: [
    {
      if: { properties: { type: { const: 'shared_artifact.republish' } } },
      then: { required: ['source'] },
    },
    {
      if: { properties: { type: { const: 'shared_artifact.publish' } } },
      then: { required: ['source'] },
    },
  ],
};

export function appAdvisorSharedArtifactActionCatalog(): readonly AgentActionCatalogEntry[] {
  return sharedArtifactActionCatalog()
    .filter((entry) => entry.type !== 'shared_artifact.republish')
    .map((entry) =>
      entry.type !== 'shared_artifact.publish'
        ? entry
        : {
            ...entry,
            fields: [
              ...entry.fields,
              {
                name: 'projectId',
                type: 'string',
                required: false,
                description:
                  'With worktreeId: the task whose workspace holds a file or folder source. Omit both for a visual this chat showed.',
              },
              {
                name: 'worktreeId',
                type: 'string',
                required: false,
                description:
                  'With projectId: the task (worktree) whose workspace holds the file or folder.',
              },
            ],
            example: {
              type: 'shared_artifact.publish',
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              source: { type: 'file', path: 'reports/ci-cost.html' },
              audience: {
                scope: 'organization',
                organizationId: '00000000-0000-4000-8000-000000000000',
              },
            },
          },
    );
}
