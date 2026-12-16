import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/features/members/view_models/members_view_model.dart';
import 'package:mobile/ui/features/stats/view_models/stats_view_model.dart';
import 'package:mobile/ui/features/stats/views/tabs/activity_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/cost_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/overview_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/pipelines_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/team_impact_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/tokens_tab.dart';
import 'package:mobile/ui/features/stats/views/tabs/tools_tab.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_header.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_metric_tile.dart';
import 'package:provider/provider.dart';

/// One Statistics section: a label plus a builder that renders it from the
/// shared [TeamUsageResponse].
typedef _StatsSection = ({
  String label,
  Widget Function(TeamUsageResponse) build,
});

/// Maximum width Statistics lets its content occupy. Past it the surplus
/// becomes symmetric gutters, so a tablet shows one readable column.
const double kStatsContentMaxWidth = 840;

/// The organization's Statistics: a large title over the range and scope,
/// section pills, and the selected section, all from the one
/// [TeamUsageResponse] the app fetches. Pull to refresh reloads it.
class StatsScreen extends StatefulWidget {
  const StatsScreen({super.key});

  static final List<_StatsSection> _sections = [
    (label: 'Overview', build: (usage) => OverviewTab(usage: usage)),
    (label: 'Team impact', build: (usage) => TeamImpactTab(usage: usage)),
    (label: 'Tokens', build: (usage) => TokensTab(usage: usage)),
    (label: 'Observed cost', build: (usage) => CostTab(usage: usage)),
    (label: 'Pipelines', build: (usage) => PipelinesTab(usage: usage)),
    (label: 'Tools', build: (usage) => ToolsTab(usage: usage)),
    (label: 'Activity', build: (usage) => ActivityTab(usage: usage)),
  ];

  @override
  State<StatsScreen> createState() => _StatsScreenState();
}

class _StatsScreenState extends State<StatsScreen> {
  int _section = 0;

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: CanopyAppBar(
      leading: Align(
        alignment: Alignment.centerLeft,
        child: HomeMenuButton.maybeOf(context, designSystem: true),
      ),
      // The large title below names the screen; a bar title would repeat it.
      content: const SizedBox.shrink(),
    ),
    body: Builder(builder: _body),
  );

  Widget _body(BuildContext context) {
    final viewModel = context.watch<StatsViewModel>();
    final organization = context.watch<MembersViewModel>().organization;
    final insets = CanopyScaffold.contentPaddingOf(context);
    final usage = viewModel.usage;
    final subTeams = organization != null && organization.canViewUsageStats
        ? organization.subTeams
        : const <Never>[];
    final scope = viewModel.scope;
    return LayoutBuilder(
      builder: (context, constraints) {
        final gutter = math.max(
          16.0,
          (constraints.maxWidth - kStatsContentMaxWidth) / 2,
        );
        final sides = EdgeInsets.only(
          left: insets.left + gutter,
          right: insets.right + gutter,
        );
        return RefreshIndicator(
          edgeOffset: insets.top,
          onRefresh: viewModel.loadUsage,
          child: CustomScrollView(
            key: const ValueKey('stats-scroll'),
            physics: const AlwaysScrollableScrollPhysics(),
            slivers: [
              SliverPadding(
                padding: sides.copyWith(top: insets.top + 4),
                sliver: SliverToBoxAdapter(
                  child: StatsHeader(
                    subtitle: scope.teamName ?? organization?.name,
                    range: viewModel.range,
                    onRange: (range) => unawaited(viewModel.setRange(range)),
                    // Single-team organizations and viewers who can't see
                    // team statistics get no scope chrome.
                    scope: subTeams.isEmpty
                        ? null
                        : StatsScopePill(
                            selected: scope,
                            options: [
                              const StatsScope.organization(),
                              for (final team in subTeams)
                                StatsScope.team(
                                  teamId: team.id,
                                  teamName: team.name,
                                ),
                            ],
                            onChanged: (next) =>
                                unawaited(viewModel.setScope(next)),
                          ),
                  ),
                ),
              ),
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 20),
                  child: StatsSectionPicker(
                    labels: [
                      for (final section in StatsScreen._sections)
                        section.label,
                    ],
                    selected: _section,
                    onSelected: (index) => setState(() => _section = index),
                    padding: sides,
                  ),
                ),
              ),
              SliverPadding(
                padding: sides.copyWith(bottom: insets.bottom + 24),
                sliver: SliverToBoxAdapter(
                  child: _content(context, viewModel, usage),
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _content(
    BuildContext context,
    StatsViewModel viewModel,
    TeamUsageResponse? usage,
  ) {
    if (usage == null) {
      if (viewModel.error != null) {
        return StateMessageView(
          glyph: CanopyGlyph.chart4,
          title: "Couldn't load statistics",
          message: viewModel.errorMessage,
          onRetry: viewModel.loadUsage,
          scrollable: false,
        );
      }
      return const _StatsSkeleton();
    }
    // A reload keeps the last numbers in place, a step back, until the new
    // ones land, so changing the range never blanks the screen.
    final section = StatsScreen._sections[_section];
    return AnimatedOpacity(
      opacity: viewModel.isLoading ? 0.45 : 1,
      duration: AppMotion.reduced(context) ? Duration.zero : AppMotion.quick,
      child: KeyedSubtree(
        key: ValueKey('stats-section-body-$_section'),
        child: section.build(usage),
      ),
    );
  }
}

/// The Overview's shape while the first numbers load: the hero and the
/// grid of headline cards as still bars.
class _StatsSkeleton extends StatelessWidget {
  const _StatsSkeleton();

  static final _hero = TelemetryHeadlineCard(
    key: 'totalCostUsd',
    label: 'Observed cost',
    unit: TelemetryCardUnit.currency,
    value: 1284.53,
    previousValue: 1100,
  );

  static final _tile = TelemetryHeadlineCard(
    key: 'turns',
    label: 'Agent turns',
    unit: TelemetryCardUnit.count,
    value: 3120,
    previousValue: 3400,
  );

  @override
  Widget build(BuildContext context) {
    final surface = AppColors.of(context).surfaceRaised;
    Widget card(Widget child) => CanopySkeletonSurface(
      color: surface,
      radius: AppRadii.xxl,
      child: child,
    );
    return Semantics(
      label: 'Loading statistics',
      child: ExcludeSemantics(
        child: CanopySkeleton(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 12,
            children: [
              card(StatsHeroMetric(card: _hero)),
              for (var i = 0; i < 2; i++)
                IntrinsicHeight(
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    spacing: 12,
                    children: [
                      Expanded(child: card(StatsMetricTile(card: _tile))),
                      Expanded(child: card(StatsMetricTile(card: _tile))),
                    ],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
