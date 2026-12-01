import { LinearClient } from '@linear/sdk';
import { loggerFor } from '@/lib/logger';
import type { FeedbackReportType } from '@/lib/feedback/feedback-contracts';

const logger = loggerFor('feedback-linear-client');

const DEFAULT_GROUPING_LABEL = 'Feedback';
const DEFAULT_BUG_LABEL = 'Bug';
const DEFAULT_IDEA_LABEL = 'Idea';

/** A UUID looks like `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LinearFeedbackConfig {
  apiKey: string;
  /** Either a team UUID or a team key such as `CAN`. */
  teamIdOrKey: string;
  groupingLabel: string;
  bugLabel: string;
  ideaLabel: string;
}

/**
 * Resolve the Linear feedback configuration from the runtime environment.
 * Returns `null` when the feature is not configured (no `LINEAR_API_KEY` or no
 * team target) so callers can degrade to a 503 rather than crashing.
 */
export function getLinearFeedbackConfig(): LinearFeedbackConfig | null {
  const apiKey = process.env.LINEAR_API_KEY?.trim();
  const teamIdOrKey = process.env.LINEAR_FEEDBACK_TEAM_ID?.trim();
  if (!apiKey || !teamIdOrKey) {
    return null;
  }
  return {
    apiKey,
    teamIdOrKey,
    groupingLabel:
      process.env.LINEAR_FEEDBACK_LABEL?.trim() || DEFAULT_GROUPING_LABEL,
    bugLabel:
      process.env.LINEAR_FEEDBACK_BUG_LABEL?.trim() || DEFAULT_BUG_LABEL,
    ideaLabel:
      process.env.LINEAR_FEEDBACK_IDEA_LABEL?.trim() || DEFAULT_IDEA_LABEL,
  };
}

export function isLinearFeedbackConfigured(): boolean {
  return getLinearFeedbackConfig() !== null;
}

export interface CreateFeedbackIssueInput {
  issueId: string;
  type: FeedbackReportType;
  title: string;
  description: string;
  reporterEmail?: string;
}

export interface CreatedFeedbackIssue {
  issueId: string;
  issueIdentifier: string;
  url: string;
}

export interface AttachDiagnosticsInput {
  attachmentId?: string;
  issueId: string;
  bytes: Buffer;
  filename: string;
}

/**
 * Server-side Linear integration for first-class feedback reports. Resolves the
 * target team + labels (cached in-process), creates the issue, and attaches the
 * diagnostics zip as a durable Linear asset.
 */
export class LinearFeedbackClient {
  private readonly client: LinearClient;
  private readonly config: LinearFeedbackConfig;
  private teamIdPromise: Promise<string> | null = null;
  private readonly labelIdCache = new Map<string, Promise<string | null>>();

  constructor(config: LinearFeedbackConfig) {
    this.config = config;
    this.client = new LinearClient({ apiKey: config.apiKey });
  }

  static fromEnv(): LinearFeedbackClient | null {
    const config = getLinearFeedbackConfig();
    return config ? new LinearFeedbackClient(config) : null;
  }

  async createFeedbackIssue(
    input: CreateFeedbackIssueInput,
  ): Promise<CreatedFeedbackIssue> {
    // The caller persists this UUID before the mutation. A retry can recover
    // an accepted mutation whose response was lost without filing a new issue.
    const existing = await this.findFeedbackIssue(input.issueId);
    if (existing) return existing;
    const teamId = await this.resolveTeamId();
    const labelIds = await this.resolveLabelIds(teamId, input.type);

    const payload = await this.client.createIssue({
      id: input.issueId,
      teamId,
      title: input.title,
      description: buildIssueDescription(input),
      ...(labelIds.length > 0 ? { labelIds } : {}),
    });

    if (!payload.success) {
      throw new Error('Linear rejected the feedback issue creation.');
    }

    const issue = await payload.issue;
    if (!issue) {
      throw new Error('Linear did not return the created feedback issue.');
    }

    return {
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      url: issue.url,
    };
  }

  async findFeedbackIssue(
    issueId: string,
  ): Promise<CreatedFeedbackIssue | undefined> {
    const issues = await this.client.issues({
      filter: { id: { eq: issueId } },
      first: 1,
    });
    const issue = issues.nodes[0];
    return issue
      ? { issueId: issue.id, issueIdentifier: issue.identifier, url: issue.url }
      : undefined;
  }

  async hasDiagnosticsAttachment(attachmentId: string): Promise<boolean> {
    const attachments = await this.client.attachments({
      filter: { id: { eq: attachmentId } },
      first: 1,
    });
    return attachments.nodes.length > 0;
  }

  async attachDiagnostics(input: AttachDiagnosticsInput): Promise<void> {
    if (
      input.attachmentId &&
      (await this.hasDiagnosticsAttachment(input.attachmentId))
    )
      return;
    const upload = await this.client.fileUpload(
      'application/zip',
      input.filename,
      input.bytes.byteLength,
    );
    const uploadFile = upload.uploadFile;
    if (!upload.success || !uploadFile) {
      throw new Error('Linear did not return a diagnostics upload target.');
    }

    const headers = new Headers();
    headers.set('Content-Type', 'application/zip');
    for (const header of uploadFile.headers) {
      headers.set(header.key, header.value);
    }

    const uploadResponse = await fetch(uploadFile.uploadUrl, {
      method: 'PUT',
      headers,
      body: new Uint8Array(input.bytes),
    });
    if (!uploadResponse.ok) {
      throw new Error(
        `Diagnostics upload to Linear failed with status ${uploadResponse.status}.`,
      );
    }

    const attachment = await this.client.createAttachment({
      ...(input.attachmentId ? { id: input.attachmentId } : {}),
      issueId: input.issueId,
      url: uploadFile.assetUrl,
      title: input.filename,
    });
    if (!attachment.success) {
      throw new Error('Linear rejected the diagnostics attachment.');
    }
  }

  private async resolveTeamId(): Promise<string> {
    if (UUID_PATTERN.test(this.config.teamIdOrKey)) {
      return this.config.teamIdOrKey;
    }
    if (!this.teamIdPromise) {
      this.teamIdPromise = this.lookupTeamIdByKey(this.config.teamIdOrKey);
    }
    return this.teamIdPromise;
  }

  private async lookupTeamIdByKey(key: string): Promise<string> {
    const teams = await this.client.teams({
      filter: { key: { eq: key } },
      first: 1,
    });
    const team = teams.nodes[0];
    if (!team) {
      throw new Error(`No Linear team found for key "${key}".`);
    }
    return team.id;
  }

  private async resolveLabelIds(
    teamId: string,
    type: FeedbackReportType,
  ): Promise<string[]> {
    const typeLabel =
      type === 'bug' ? this.config.bugLabel : this.config.ideaLabel;
    // We concatenate the grouping and type labels into a single label name
    // (e.g. `Feedback Bug` / `Feedback Idea`) rather than applying two separate
    // labels. Standalone `Bug` / `Idea` labels collide with the team's existing
    // triage labels and queries, so the combined name keeps feedback issues
    // filterable without polluting those queries.
    const combinedLabel = `${this.config.groupingLabel} ${typeLabel}`;
    const id = await this.resolveLabelId(teamId, combinedLabel);
    return id ? [id] : [];
  }

  private async resolveLabelId(
    teamId: string,
    name: string,
  ): Promise<string | null> {
    const cached = this.labelIdCache.get(name);
    if (cached) {
      return cached;
    }
    const lookup = this.resolveOrCreateLabelId(teamId, name);
    this.labelIdCache.set(name, lookup);
    return lookup;
  }

  private async resolveOrCreateLabelId(
    teamId: string,
    name: string,
  ): Promise<string | null> {
    const existing = await this.lookupLabelId(name);
    if (existing) {
      return existing;
    }
    // The combined feedback labels are Canopy-owned, so create them on demand
    // in the target team the first time we file feedback rather than requiring
    // someone to pre-create them in Linear.
    return this.createLabel(teamId, name);
  }

  private async createLabel(
    teamId: string,
    name: string,
  ): Promise<string | null> {
    try {
      const payload = await this.client.createIssueLabel({ name, teamId });
      if (payload.success && payload.issueLabelId) {
        return payload.issueLabelId;
      }
      logger.warn('Linear did not return a created feedback label', { name });
      return null;
    } catch (error) {
      // Creation can race with a concurrent submission (Linear enforces unique
      // label names within a team). Re-resolve by name so the issue still gets
      // tagged instead of silently dropping the label.
      logger.warn('Failed to create Linear feedback label; re-resolving', {
        name,
        error,
      });
      return this.lookupLabelId(name);
    }
  }

  private async lookupLabelId(name: string): Promise<string | null> {
    try {
      const labels = await this.client.issueLabels({
        filter: { name: { eq: name } },
        first: 1,
      });
      return labels.nodes[0]?.id ?? null;
    } catch (error) {
      // A missing label must not fail the whole submission — the issue can be
      // filed without it and triaged manually.
      logger.warn('Failed to resolve Linear feedback label', { name, error });
      return null;
    }
  }
}

function buildIssueDescription(input: CreateFeedbackIssueInput): string {
  const lines: string[] = [input.description.trim(), ''];
  lines.push('---');
  lines.push(
    `**Reported via:** Canopy in-app feedback (${input.type === 'bug' ? 'Bug' : 'Idea'})`,
  );
  if (input.reporterEmail) {
    lines.push(`**Reporter:** ${input.reporterEmail}`);
  }
  return lines.join('\n');
}
