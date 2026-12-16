import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';

/// One piece of a row's metadata: plain, or a status in its color.
typedef _Fact = ({String label, Color? ink});

/// How a row presents its item: the node glyph and its color, what the
/// actor did, the subject, and the facts under it.
typedef _Presentation = ({
  CanopyGlyph glyph,
  Color ink,
  String verb,
  String? title,
  List<_Fact> facts,
});

/// The color a status string reads in, from the operational vocabulary;
/// null for a status with no settled meaning.
Color? feedStatusInk(String status, StatusColors colors) =>
    switch (status.toLowerCase()) {
      'success' || 'completed' || 'passed' || 'approved' => colors.success,
      'failure' || 'failed' || 'error' => colors.failed,
      'running' || 'pending' || 'in_progress' || 'queued' => colors.active,
      _ => null,
    };

/// One [FeedItem] on the Timeline: a glyph node on the day's rail beside who
/// did what, its subject and its facts, then the next day's heading when the
/// next row starts a new day.
///
/// The [switch] over [FeedItem] is exhaustive; a new variant fails to
/// compile until it has a presentation here.
class FeedTimelineRow extends StatelessWidget {
  const FeedTimelineRow({
    super.key,
    required this.item,
    this.continues = false,
    this.headingAfter,
  });

  final FeedItem item;

  /// Whether another row of the same day follows, so the rail runs on.
  final bool continues;

  /// The next day's heading, when the next row starts a new day. A row never
  /// carries its own heading, so rows arriving above it can't move it.
  final String? headingAfter;

  static const double _node = 36;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final status = StatusColors.of(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final p = switch (item) {
      AgentSessionFeedItem i => _agentSession(i, status),
      PrMergedFeedItem i => _prMerged(i, status),
      PrOpenedFeedItem i => _prOpened(i, status),
      PipelineRunFeedItem i => _pipelineRun(i, status),
      PlanApprovedFeedItem i => _planApproved(i, status),
      PlanSharedFeedItem i => _planShared(i, status),
      PlanUpdatedFeedItem i => _planUpdated(i, status),
      WorktreeStartedFeedItem i => _worktreeStarted(i, status),
      WorktreeUpdatedFeedItem i => _worktreeUpdated(i, status),
      RunFailedFeedItem i => _runFailed(i, status),
      RunSharedFeedItem i => _runShared(i, status),
    };
    final title = p.title;
    final headingAfter = this.headingAfter;
    final secondary = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final row = Stack(
      children: [
        if (continues)
          PositionedDirectional(
            start: _node / 2 - 1,
            top: _node + 6,
            bottom: 2,
            width: 2,
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: colors.border,
                borderRadius: BorderRadius.circular(1),
              ),
            ),
          ),
        Padding(
          padding: EdgeInsets.only(bottom: continues ? 22 : 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ExcludeSemantics(
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: p.ink.withValues(alpha: dark ? 0.18 : 0.12),
                    borderRadius: BorderRadius.circular(AppRadii.lg),
                  ),
                  child: SizedBox.square(
                    dimension: _node,
                    child: Center(
                      child: CanopyIcon(glyph: p.glyph, size: 18, tint: p.ink),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    // The actor and what they did, centered on the node.
                    ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: _node),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          Expanded(
                            child: Text.rich(
                              TextSpan(
                                children: [
                                  TextSpan(
                                    text: item.actor.displayName ?? 'Someone',
                                    style: AppTypography.strong.copyWith(
                                      color: colors.foreground,
                                    ),
                                  ),
                                  TextSpan(text: ' ${p.verb}'),
                                ],
                              ),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: AppTypography.body.copyWith(
                                color: colors.foregroundSecondary,
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Text(
                            formatRelativeTime(item.occurredAt),
                            style: secondary.copyWith(
                              fontSize: 12,
                              color: colors.foregroundMuted,
                              fontFeatures: const [
                                ...AppTypography.features,
                                FontFeature.tabularFigures(),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (title != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(
                          title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.strongTitle.copyWith(
                            color: colors.foreground,
                          ),
                        ),
                      ),
                    if (p.facts.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: [
                            for (final fact in p.facts) _FactPill(fact: fact),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ],
    );
    // The heading stays its own node, so heading navigation reaches it. The
    // Column is there either way, so the tree keeps its shape when the next
    // row's day changes.
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        MergeSemantics(child: row),
        if (headingAfter != null) FeedDayHeading(label: headingAfter),
      ],
    );
  }

  // ── Presentations ──────────────────────────────────────────────────────

  static _Fact _fact(String label) => (label: label, ink: null);

  static _Fact _status(String status, StatusColors colors) =>
      (label: _sentence(status), ink: feedStatusInk(status, colors));

  static String _cost(num usd) => '\$${usd.toStringAsFixed(3)}';

  static _Presentation _agentSession(
    AgentSessionFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.agent,
    ink: colors.accent,
    verb: 'ran an agent session',
    title: null,
    facts: [
      _status(item.latestStatus, colors),
      _fact('${formatCount(item.turnCount)} turns'),
      if (item.totalCostUsd case final cost?) _fact(_cost(cost)),
      if (item.latestModel case final model?) _fact(model),
    ],
  );

  static _Presentation _prMerged(PrMergedFeedItem item, StatusColors colors) =>
      (
        // Merged is always purple in the shared status vocabulary.
        glyph: CanopyGlyph.merged,
        ink: colors.merged,
        verb: 'merged a pull request',
        title: item.title,
        facts: [
          _fact('${item.repoName} #${item.prNumber.toInt()}'),
          if (item.additions case final additions?)
            (label: '+${formatCount(additions)}', ink: colors.success),
          if (item.deletions case final deletions?)
            (label: '−${formatCount(deletions)}', ink: colors.failed),
        ],
      );

  static _Presentation _prOpened(PrOpenedFeedItem item, StatusColors colors) =>
      (
        // Open PRs read green, matching the desktop PR-state badge.
        glyph: CanopyGlyph.pullRequest,
        ink: colors.success,
        verb: 'opened a pull request',
        title: item.title,
        facts: [
          _fact('${item.repoName} #${item.prNumber.toInt()}'),
          _status(item.checkStatus, colors),
          if (item.hasConflicts) (label: 'Conflicts', ink: colors.warning),
        ],
      );

  static _Presentation _pipelineRun(
    PipelineRunFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.workflows,
    ink: feedStatusInk(item.status, colors) ?? colors.neutral,
    verb: 'ran a pipeline',
    title: item.pipelineName,
    facts: [
      _status(item.status, colors),
      if (item.stepCount case final steps?)
        _fact('${formatCount(steps)} steps'),
      if (item.runDurationMs case final duration?)
        _fact(formatDuration(duration)),
    ],
  );

  static _Presentation _planApproved(
    PlanApprovedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.squareChecklist,
    ink: colors.success,
    verb: 'approved a plan',
    title: item.title,
    facts: [
      if (item.planVersion case final version?) _fact('v${version.toInt()}'),
      if (item.reviewStatus case final review?) _status(review, colors),
    ],
  );

  static _Presentation _planShared(
    PlanSharedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.shareAndroid,
    ink: colors.special,
    verb: 'shared a plan',
    title: item.title,
    facts: [_fact(_sentence(item.shareScope))],
  );

  static _Presentation _planUpdated(
    PlanUpdatedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.noteText,
    ink: colors.neutral,
    verb: 'updated a plan',
    title: item.title,
    facts: [
      if (item.remoteRevisionNumber case final revision?)
        _fact('Revision ${revision.toInt()}'),
      _fact(_sentence(item.shareScope)),
    ],
  );

  static _Presentation _worktreeStarted(
    WorktreeStartedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.branch,
    ink: colors.accent,
    verb: 'started a worktree',
    title: item.branchName,
    facts: [if (item.workspaceName case final workspace?) _fact(workspace)],
  );

  static _Presentation _worktreeUpdated(
    WorktreeUpdatedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.gitBranchLine,
    ink: colors.neutral,
    verb: 'updated a worktree',
    title: item.branchName,
    facts: const [],
  );

  static _Presentation _runFailed(
    RunFailedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.exclamationTriangle,
    ink: colors.failed,
    verb: 'had a run fail',
    title: item.label,
    facts: [
      _status(item.status, colors),
      if (item.model case final model?) _fact(model),
    ],
  );

  static _Presentation _runShared(
    RunSharedFeedItem item,
    StatusColors colors,
  ) => (
    glyph: CanopyGlyph.shareAndroid,
    ink: colors.accent,
    verb: 'shared a run',
    title: item.title,
    facts: [
      _status(item.status, colors),
      _fact('${formatCount(item.turnCount)} turns'),
      _fact('${formatCount(item.toolUseCount)} tools'),
      if (item.totalCostUsd case final cost?) _fact(_cost(cost)),
      if (item.model case final model?) _fact(model),
    ],
  );
}

/// A day's heading on the Timeline: above the first row, and at the end of a
/// day's last row before the next day.
class FeedDayHeading extends StatelessWidget {
  const FeedDayHeading({super.key, required this.label});

  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(2, 12, 2, 14),
    child: Semantics(
      header: true,
      // One line, so a longer label can't change the height above the rows.
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: AppTypography.sectionHeading.copyWith(
          color: AppColors.of(context).foreground,
        ),
      ),
    ),
  );
}

/// `in_progress` → `In progress`, for raw status and scope values.
String _sentence(String value) {
  final words = value.replaceAll(RegExp(r'[_-]+'), ' ').trim().toLowerCase();
  if (words.isEmpty) return value;
  return words[0].toUpperCase() + words.substring(1);
}

class _FactPill extends StatelessWidget {
  const _FactPill({required this.fact});

  final _Fact fact;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final ink = fact.ink;
    final dark = Theme.of(context).brightness == Brightness.dark;
    return ConstrainedBox(
      // A long branch, workspace or repo name ellipsizes in place.
      constraints: const BoxConstraints(maxWidth: 220),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: ink == null
              ? colors['bg-muted']
              : ink.withValues(alpha: dark ? 0.18 : 0.12),
          borderRadius: BorderRadius.circular(AppRadii.sm + 2),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
          child: Text(
            fact.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: (ink == null ? AppTypography.regular : AppTypography.strong)
                .copyWith(
                  fontSize: 12,
                  height: 16 / 12,
                  color: ink ?? colors.foregroundSecondary,
                  fontFeatures: const [
                    ...AppTypography.features,
                    FontFeature.tabularFigures(),
                  ],
                ),
          ),
        ),
      ),
    );
  }
}
