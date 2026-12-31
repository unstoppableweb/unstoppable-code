import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/navigation/home_recent_card_row.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/typography.dart';
import 'home_entrance.dart';
import 'home_needs_you.dart';
import 'home_recent_summary.dart';
import 'home_title.dart';

class HomeRecentSection extends StatelessWidget {
  const HomeRecentSection({
    super.key,
    required this.recents,
    required this.contextLabel,
    required this.onOpen,
    required this.onSeeAll,
    required this.entrance,
    this.bots,
    this.decisions,
  });

  final HomeRecentChatsSnapshot recents;

  final String contextLabel;
  final ValueChanged<HomeRecentChat> onOpen;

  final VoidCallback? onSeeAll;

  final HomeEntranceGate entrance;

  final Widget? bots;

  final HomeDecisionsDestination? decisions;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    final decisions = switch (this.decisions) {
      final it? when it.available && it.waiting.isNotEmpty => it,
      _ => null,
    };
    final summary = summarizeHomeRecents(
      recents.chats,
      cardsShown: decisions == null ? homeNeedsYouCardsShown : 0,
    );
    final cardCount = decisions?.waiting.length ?? summary.needsYou.length;
    if (recents.chats.isNotEmpty) entrance.closeAfterFrame();
    final rowHeight = HomeRecentCardRow.heightOf(context);
    final firstCardIndex = bots == null ? 0 : 1;
    return Column(
      key: const ValueKey('home-recent'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        HomeTitle(
          needsYouCount: summary.needsYouCount + (decisions?.waitingCount ?? 0),
          unreadCount: summary.unreadCount,
        ),
        const SizedBox(height: 20),
        if (bots case final bots?) ...[
          HomeEntrance(
            key: const ValueKey('home-bots-entrance'),
            gate: entrance,
            index: 0,
            child: bots,
          ),
          const SizedBox(height: 16),
        ],
        if (decisions != null) ...[
          for (final (index, decision) in decisions.waiting.indexed)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: HomeEntrance(
                key: ValueKey('home-needs-you-entrance-${decision.id}'),
                gate: entrance,
                index: firstCardIndex + index,
                child: HomeNeedsYouCard.decision(
                  decision: decision,
                  onOpen: () => decisions.open(context, decision.id),
                ),
              ),
            ),
          Align(
            alignment: AlignmentDirectional.centerEnd,
            child: TextButton(
              key: const ValueKey('home-decisions-see-all'),
              onPressed: decisions.openAll,
              style: TextButton.styleFrom(
                textStyle: theme.textTheme.labelLarge,
                foregroundColor: colors['fg-accent'],
              ),
              child: Text(
                decisions.waitingCount > decisions.waiting.length
                    ? 'See all ${decisions.waitingCount} decisions'
                    : 'See all decisions',
              ),
            ),
          ),
        ],
        for (final (index, chat) in summary.needsYou.indexed)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: HomeEntrance(
              key: ValueKey('home-needs-you-entrance-${chat.key}'),
              gate: entrance,
              index: firstCardIndex + index,
              child: HomeNeedsYouCard.chat(
                chat: chat,
                onOpen: () => onOpen(chat),
              ),
            ),
          ),
        if (summary.needsYou.isNotEmpty) const SizedBox(height: 12),
        Row(
          children: [
            Expanded(
              child: Semantics(
                header: true,
                child: Text(
                  'Recent',
                  style: AppTypography.sectionHeading.copyWith(
                    color: colors.foreground,
                  ),
                ),
              ),
            ),
            TextButton(
              key: const ValueKey('home-recent-see-all'),
              onPressed: onSeeAll,
              style: TextButton.styleFrom(
                textStyle: theme.textTheme.labelLarge,
                foregroundColor: colors['fg-accent'],
              ),
              child: const Text('See all'),
            ),
          ],
        ),
        const SizedBox(height: 4),
        SizedBox(
          key: const ValueKey('home-recent-rows'),
          height: homeRecentChatsShown * rowHeight + (homeRecentChatsShown - 1),
          child: Align(
            alignment: Alignment.topCenter,
            child: summary.recent.isNotEmpty
                ? HomeEntrance(
                    key: const ValueKey('home-recent-card'),
                    gate: entrance,
                    index: firstCardIndex + cardCount,
                    child: _RecentCard(
                      rows: [
                        for (final chat in summary.recent)
                          HomeRecentCardRow(
                            key: ValueKey('home-recent-${chat.key}'),
                            entry: chat,
                            onTap: () => onOpen(chat),
                          ),
                      ],
                    ),
                  )
                : recents.loading
                ? CanopySkeleton(
                    child: CanopySkeletonSurface(
                      color: colors.surfaceRaised,
                      radius: AppRadii.xxl,
                      child: _RecentCard(
                        rows: [
                          for (
                            var slot = 0;
                            slot < homeRecentChatsShown;
                            slot++
                          )
                            _sampleRow(slot),
                        ],
                      ),
                    ),
                  )
                : recents.connected
                ? Padding(
                    padding: const EdgeInsets.fromLTRB(4, 8, 4, 0),
                    child: Text(
                      summary.needsYou.isEmpty
                          ? 'No recent chats in $contextLabel.'
                          : 'No other recent chats in $contextLabel.',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: colors.foregroundSecondary,
                      ),
                    ),
                  )
                : const SizedBox.shrink(),
          ),
        ),
        const SizedBox(height: 28),
      ],
    );
  }
}

class _RecentCard extends StatelessWidget {
  const _RecentCard({required this.rows});
  final List<Widget> rows;

  @override
  Widget build(BuildContext context) {
    final divider = Divider(
      height: 1,
      thickness: 1,
      indent: HomeRecentCardRow.textInset,
      color: AppColors.of(context).border,
    );
    return CanopyCard(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final (index, row) in rows.indexed) ...[
            if (index > 0) divider,
            row,
          ],
        ],
      ),
    );
  }
}

const _sampleRows = [
  ('Investigate the mobile connection drops', 'canopy · relay-reconnect'),
  ('Draft release notes', 'Orchestrator'),
  ('Fix the flaky sidebar test', 'canopy · sidebar-flake'),
  ('Plan the Q1 roadmap', 'Planning'),
  ('Review the pricing page copy', 'web · pricing-copy'),
];

Widget _sampleRow(int slot) {
  final (title, subtitle) = _sampleRows[slot % _sampleRows.length];
  return HomeRecentCardRow(
    entry: HomeRecentChat(
      key: 'sample-$slot',
      title: title,
      subtitle: subtitle,
      kind: RecentChatKind.worktree,
      computerName: '',
      attention: RecentChatAttention.none,
      activityAt: null,
      isCurrent: () => false,
      open: (_, _) async {},
    ),
  );
}
