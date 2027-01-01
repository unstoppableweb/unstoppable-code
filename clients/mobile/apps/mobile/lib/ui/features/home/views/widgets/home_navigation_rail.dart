import 'dart:math' as math;

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';

import 'home_navigation_drawer.dart';
import 'home_waiting_count.dart';

class HomeNavigationRail extends StatelessWidget {
  const HomeNavigationRail({
    super.key,
    required this.tabs,
    required this.selectedTab,
    required this.onSelected,
    required this.listVisible,
    required this.onToggleList,
    required this.onSearch,
    this.onNewChat,
    this.decisionsWaiting = 0,
  });
  final List<HomeTab> tabs;
  final HomeTab? selectedTab;
  final ValueChanged<HomeTab> onSelected;
  final bool listVisible;
  final VoidCallback onToggleList, onSearch;
  final VoidCallback? onNewChat;
  final int decisionsWaiting;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final orchestrator = HomeOrchestratorDestination.maybeOf(context);
    final destinations = [
      if (tabs.contains(HomeTab.chat)) HomeTab.chat,
      if (tabs.contains(HomeTab.advisor)) HomeTab.advisor,
      for (final tab in [...contextHomeTabs, ...accountHomeTabs])
        if (tabs.contains(tab)) tab,
      if (tabs.contains(HomeTab.account)) HomeTab.account,
    ];
    Widget action(
      CanopyGlyph glyph,
      String label,
      VoidCallback? press, {
      bool selected = false,
      int count = 0,
      BotGlyphView? avatar,
    }) => Semantics(
      selected: selected,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: selected ? colors.background : null,
          borderRadius: BorderRadius.circular(24),
        ),
        child: Stack(
          children: [
            CanopyIconButton.custom(
              shape: CanopyIconButtonShape.circular,
              iconBuilder: (tint, size) => OrchestratorGlyph(
                avatar: avatar,
                size: size,
                fallback: CanopyIcon(glyph: glyph, size: size, tint: tint),
              ),
              tooltip: count == 0 ? label : '$label, $count waiting',
              onPressed: press,
              tint: selected ? colors.foreground : colors.foregroundSecondary,
            ),
            if (count > 0)
              PositionedDirectional(
                end: 0,
                top: 0,
                child: IgnorePointer(
                  child: ExcludeSemantics(
                    child: MediaQuery.withNoTextScaling(
                      child: HomeWaitingCount(count: count),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
    return Material(
      key: const ValueKey('home-adaptive-rail'),
      color: colors.background,
      child: LayoutBuilder(
        builder: (context, constraints) => SingleChildScrollView(
          child: ConstrainedBox(
            constraints: BoxConstraints(
              minHeight: math.max(0, constraints.maxHeight),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      CanopyOverlayAction(
                        glyph: CanopyGlyph.sidebar,
                        label: listVisible ? 'Hide chats' : 'Show chats',
                        onPressed: onToggleList,
                      ),
                      const SizedBox(height: 8),
                      if (onNewChat case final onNewChat?) ...[
                        CanopyOverlayAction(
                          glyph: CanopyGlyph.editBig,
                          label: 'New chat',
                          onPressed: onNewChat,
                        ),
                        const SizedBox(height: 8),
                      ],
                      CanopyOverlayAction(
                        glyph: CanopyGlyph.magnifyingGlass,
                        label: 'Search chats',
                        onPressed: onSearch,
                      ),
                    ],
                  ),
                  Padding(
                    padding: const EdgeInsets.only(top: 24),
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: colors.surfaceRaised,
                        borderRadius: BorderRadius.circular(28),
                      ),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            for (final tab in destinations) ...[
                              action(
                                tab == HomeTab.chat
                                    ? CanopyGlyph.bubbleText
                                    : HomeNavigationDrawer.glyphFor(tab),
                                tab == HomeTab.chat
                                    ? 'Chats'
                                    : HomeNavigationDrawer.labelFor(
                                        tab,
                                        orchestratorName: orchestrator?.name,
                                      ),
                                () => onSelected(tab),
                                selected: selectedTab == tab,
                                count: tab == HomeTab.decisions
                                    ? decisionsWaiting
                                    : 0,
                                avatar: tab == HomeTab.advisor
                                    ? orchestrator?.glyph
                                    : null,
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
