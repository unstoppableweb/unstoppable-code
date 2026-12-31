import 'dart:async';
import 'dart:math' as math;

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/segmented-control/canopy_segmented_control.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

import 'decision_card.dart';
import 'decision_send_notice.dart';
import 'decisions_inbox.dart';
import 'decisions_status_view.dart';

enum _Tab { open, answered }

typedef _Group = ({String title, List<DecisionView> decisions});

class DecisionsScreen extends StatefulWidget {
  const DecisionsScreen({
    super.key,
    required this.inbox,
    required this.active,
    required this.onOpen,
  });

  final DecisionsInbox inbox;
  final bool active;
  final void Function(BuildContext context, String decisionId) onOpen;

  @override
  State<DecisionsScreen> createState() => _DecisionsScreenState();
}

class _DecisionsScreenState extends State<DecisionsScreen> {
  static const _maxWidth = 640.0;

  var _tab = _Tab.open;
  String? _botId;

  DecisionsInbox get _inbox => widget.inbox;

  void _select(_Tab tab) {
    setState(() => _tab = tab);
    _reportAnswered();
  }

  void _reportAnswered() =>
      _inbox.showAnswered(widget.active && _tab == _Tab.answered);

  @override
  void didUpdateWidget(DecisionsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    _reportAnswered();
  }

  @override
  void dispose() {
    _inbox.showAnswered(false);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: _appBar(context),
    body: ListenableBuilder(
      listenable: _inbox,
      builder: (context, _) => _body(context),
    ),
  );

  Widget _body(BuildContext context) {
    final insets = CanopyScaffold.contentPaddingOf(context);
    return LayoutBuilder(
      builder: (context, constraints) {
        final gutter = math.max(16.0, (constraints.maxWidth - _maxWidth) / 2);
        final sides = EdgeInsets.only(
          left: insets.left + gutter,
          right: insets.right + gutter,
        );
        return Column(
          children: [
            Expanded(
              child: RefreshIndicator(
                edgeOffset: insets.top,
                onRefresh: _inbox.refresh,
                child: CustomScrollView(
                  key: ValueKey('decisions-${_tab.name}'),
                  physics: const AlwaysScrollableScrollPhysics(),
                  slivers: [
                    SliverPadding(
                      padding: sides.copyWith(top: insets.top + 4, bottom: 16),
                      sliver: SliverToBoxAdapter(child: _header(context)),
                    ),
                    ..._content(sides),
                    SliverPadding(
                      padding: EdgeInsets.only(bottom: insets.bottom + 24),
                    ),
                  ],
                ),
              ),
            ),
            if (_inbox.sends.isNotEmpty)
              Padding(
                padding: sides.copyWith(top: 8, bottom: insets.bottom + 4),
                child: DecisionSendNotices(
                  inbox: _inbox,
                  onReview: (id) => widget.onOpen(context, id),
                ),
              ),
          ],
        );
      },
    );
  }

  bool get _hasLists => _inbox.status == DecisionsStatus.ready;

  Widget _header(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          header: true,
          child: Text(
            'Decisions',
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        const SizedBox(height: 4),
        Row(
          spacing: 6,
          children: [
            ExcludeSemantics(
              child: CanopyIcon(
                glyph: CanopyGlyph.monitor,
                size: 16,
                tint: colors.foregroundSecondary,
              ),
            ),
            Expanded(
              child: Text(
                _inbox.computerName,
                key: const ValueKey('decisions-computer'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppTypography.body.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
            ),
          ],
        ),
        if (_hasLists) ...[
          const SizedBox(height: 18),
          CanopySegmentedControl(
            label: 'Decisions to show',
            options: _Tab.values,
            selected: _tab,
            labelOf: (tab) => switch (tab) {
              _Tab.open => 'Open',
              _Tab.answered => 'Answered',
            },
            onChanged: _select,
          ),
          ?_filter,
          if (!_inbox.online || _inbox.stale) ...[
            const SizedBox(height: 16),
            _staleNotice(),
          ],
          if (_tab == _Tab.open
              ? _inbox.someOpenUnreadable
              : _inbox.someAnsweredUnreadable) ...[
            const SizedBox(height: 16),
            const InlineNotice(
              key: ValueKey('decisions-unreadable'),
              glyph: CanopyGlyph.warningSign,
              state: 'Some decisions are missing.',
              explanation: 'Update this app to see all of them.',
            ),
          ],
        ],
      ],
    );
  }

  Widget _staleNotice() => InlineNotice(
    key: const ValueKey('decisions-stale'),
    glyph: _inbox.online ? CanopyGlyph.warningSign : CanopyGlyph.monitor,
    state: _inbox.online
        ? "Couldn't refresh."
        : '${_inbox.computerName} is offline.',
    explanation: 'These decisions may be out of date.',
    actions: [
      (
        label: 'Try again',
        glyph: CanopyGlyph.arrowRotateClockwise,
        onPressed: () => unawaited(
          _inbox.online ? _inbox.refresh() : _inbox.source.reconnect(),
        ),
      ),
    ],
  );

  List<DecisionView> get _all {
    final groups = _inbox.groups;
    return switch (_tab) {
      _Tab.open => [...groups.waiting, ...groups.held, ...groups.snoozed],
      _Tab.answered => _inbox.answered ?? const [],
    };
  }

  Set<String> get _botIds => {for (final decision in _all) decision.botId};

  String? get _filteredBot => _botIds.contains(_botId) ? _botId : null;

  Widget? get _filter {
    final ids = _botIds;
    if (ids.length < 2) return null;
    final selected = _filteredBot;
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Semantics(
        label: 'Bot',
        container: true,
        child: SingleChildScrollView(
          key: const ValueKey('decisions-bot-filter'),
          scrollDirection: Axis.horizontal,
          child: Row(
            spacing: 8,
            children: [
              for (final id in [null, ...ids])
                _FilterPill(
                  key: ValueKey('decisions-bot-${id ?? 'all'}'),
                  label: id == null
                      ? 'All Bots'
                      : _inbox.source.bot(id)?.name ?? 'Bot',
                  selected: id == selected,
                  onTap: () => setState(() => _botId = id),
                ),
            ],
          ),
        ),
      ),
    );
  }

  List<_Group> get _groups {
    final bot = _filteredBot;
    List<DecisionView> of(List<DecisionView> decisions) => [
      for (final decision in decisions)
        if (bot == null || decision.botId == bot) decision,
    ];
    final groups = _inbox.groups;
    return [
      for (final group in switch (_tab) {
        _Tab.open => [
          (title: 'Waiting for you', decisions: of(groups.waiting)),
          (title: 'On hold', decisions: of(groups.held)),
          (title: 'Snoozed', decisions: of(groups.snoozed)),
        ],
        _Tab.answered => [
          (title: '', decisions: of(_inbox.answered ?? const [])),
        ],
      })
        if (group.decisions.isNotEmpty) group,
    ];
  }

  List<Widget> _content(EdgeInsets sides) {
    if (!_hasLists) {
      return [
        _filled(
          DecisionsStatusView(
            inbox: _inbox,
            ready: const SizedBox.shrink(),
            loading: _Loading(padding: sides),
            scrollable: false,
          ),
          leaves: _inbox.status == DecisionsStatus.loading,
        ),
      ];
    }
    if (_tab == _Tab.answered && _inbox.answered == null) {
      return [
        _filled(
          _inbox.answeredFailed
              ? StateMessageView(
                  glyph: CanopyGlyph.warningSign,
                  title: "Couldn't load answers.",
                  onRetry: _inbox.refresh,
                  retryLabel: 'Try again',
                  scrollable: false,
                )
              : _Loading(padding: sides),
          leaves: !_inbox.answeredFailed,
        ),
      ];
    }
    final groups = _groups;
    if (groups.isEmpty) {
      return [
        _filled(
          _tab == _Tab.open
              ? const StateMessageView(
                  glyph: CanopyGlyph.squareChecklist,
                  title: 'Nothing to decide',
                  message:
                      'When a Bot needs your call to keep going, the decision '
                      'shows here with its context and a suggested answer.',
                  scrollable: false,
                )
              : const StateMessageView(
                  glyph: CanopyGlyph.squareChecklist,
                  title: 'No answers yet',
                  message:
                      'Decisions you answer show here with what you chose.',
                  scrollable: false,
                ),
        ),
      ];
    }
    final now = _inbox.now();
    return [
      for (final group in groups) ...[
        if (group.title.isNotEmpty)
          SliverPadding(
            padding: sides.copyWith(top: 8, bottom: 10),
            sliver: SliverToBoxAdapter(
              child: Semantics(
                header: true,
                child: Text(
                  group.title,
                  style: AppTypography.sectionHeading.copyWith(
                    color: AppColors.of(context).foreground,
                  ),
                ),
              ),
            ),
          ),
        SliverPadding(
          padding: sides.copyWith(bottom: 16),
          sliver: SliverList.separated(
            itemCount: group.decisions.length,
            separatorBuilder: (_, _) => const SizedBox(height: 12),
            itemBuilder: (context, index) {
              final decision = group.decisions[index];
              return DecisionCard(
                key: ValueKey('decision-card-${decision.decisionId}'),
                decision: decision,
                bot: _inbox.source.bot(decision.botId),
                now: now,
                onTap: () => widget.onOpen(context, decision.decisionId),
              );
            },
          ),
        ),
      ],
    ];
  }

  Widget _filled(Widget child, {bool leaves = false}) => leaves
      ? SliverToBoxAdapter(child: child)
      : SliverFillRemaining(hasScrollBody: false, child: child);
}

class DecisionsWithoutComputer extends StatelessWidget {
  const DecisionsWithoutComputer({super.key});

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: _appBar(context),
    body: const StateMessageView(
      glyph: CanopyGlyph.monitor,
      title: 'Connect a computer to see its decisions',
    ),
  );
}

CanopyAppBar _appBar(BuildContext context) => CanopyAppBar(
  leading: Align(
    alignment: Alignment.centerLeft,
    child: HomeMenuButton.maybeOf(context, designSystem: true),
  ),
  content: const SizedBox.shrink(),
);

class _FilterPill extends StatelessWidget {
  const _FilterPill({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      selected: selected,
      child: CanopyPressable(
        borderRadius: BorderRadius.circular(AppRadii.full),
        onTap: onTap,
        child: DecoratedBox(
          decoration: ShapeDecoration(
            color: selected ? colors['bg-accent-muted'] : colors['bg-muted'],
            shape: const StadiumBorder(),
          ),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 44, minWidth: 44),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
              child: Center(
                widthFactor: 1,
                heightFactor: 1,
                child: Text(
                  label,
                  style: AppTypography.strong.copyWith(
                    fontSize: 13,
                    height: 18 / 13,
                    color: selected
                        ? colors['fg-accent']
                        : colors.foregroundSecondary,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Loading extends StatelessWidget {
  const _Loading({required this.padding});

  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) => Padding(
    padding: padding,
    child: CanopySkeleton(
      child: Column(
        spacing: 12,
        children: [
          for (var slot = 0; slot < 3; slot++)
            CanopySkeletonSurface(
              color: AppColors.of(context).surfaceRaised,
              radius: AppRadii.xxl,
              child: const SizedBox(height: 132, width: double.infinity),
            ),
        ],
      ),
    ),
  );
}
