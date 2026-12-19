import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/core/navigation/home_computers.dart';
import 'package:mobile/ui/core/widgets/computer_status_dot.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

/// Chat-style side navigation panel for the authenticated mobile app.
///
/// The brand title is the list's first row and scrolls with it. The optional
/// [contextRow] follows it, above the destination rows (CAN-4429). The list runs
/// edge to edge, under the status and navigation bars; a short scrim dims the
/// status bar strip so rows passing beneath it stay out of the way.
///
/// Rendered by [HomeShell] as the base layer of its slide-behind menu: the
/// panel is pinned underneath the main content, which slides aside to reveal
/// it. Closing happens by tapping or dragging the content card, so the panel
/// itself carries no close affordance.
///
/// [HomeTab.chat] and [HomeTab.account] never get a row. Their entry points
/// are pinned along the bottom edge above the list and stay put while the rows
/// scroll underneath: the Settings button, which opens Settings, on the right,
/// and, only for a host without [computers], the Chat button on the left
/// (CAN-2930); with computers, a computer row opens Home. Members, the only
/// one of the [settingsHomeTabs], gets no row either; Settings lists it
/// (CAN-3558).
///
/// The menu switches computers, agents and organizations (CAN-10067): the
/// [contextHomeTabs] (Timeline and Statistics) sit directly under the context
/// row they are scoped to; then a Computers section lists [computers] with
/// their connection, and a tap shows that computer on Home; the remaining
/// destination rows (the Orchestrator) follow under Agents, then the selected
/// computer's custom Bots, as the desktop's Agents list shows them; a Bot's
/// row opens its Primary chat through [onOpenBot]. Recent chats live on Home.
class HomeNavigationDrawer extends StatelessWidget {
  const HomeNavigationDrawer({
    required this.tabs,
    this.contextRow,
    required this.selectedTab,
    required this.onSelected,
    this.computers,
    this.onSelectComputer,
    this.onConnectComputer,
    this.onNewChat,
    this.onOpenSettings,
    this.onOpenBot,
    super.key,
  });

  final List<HomeTab> tabs;

  /// The workspace context control, between the wordmark and the destination
  /// rows (CAN-4429); null omits it.
  final Widget? contextRow;

  /// The highlighted tab; null while a recent chat is showing instead.
  final HomeTab? selectedTab;
  final ValueChanged<HomeTab> onSelected;

  /// Saved computers; null leaves the Computers section out.
  final List<HomeComputer>? computers;

  /// Shows the tapped computer on Home.
  final ValueChanged<String>? onSelectComputer;

  /// Opens Home to connect a computer, offered while none is saved.
  final VoidCallback? onConnectComputer;

  /// Opens a new chat from the pinned Chat button; null hides the button.
  final VoidCallback? onNewChat;

  /// Opens Settings from the pinned Settings button; null hides the button.
  final VoidCallback? onOpenSettings;

  /// Opens a custom Bot's Primary chat; null leaves the Bots out.
  final ValueChanged<HomeRecentChat>? onOpenBot;

  /// Gap between the pinned buttons and the drawer's side and bottom safe
  /// edges.
  static const double _pinnedInset = 32;

  /// Height of the pinned button row; both buttons clear the 44px touch-target
  /// floor, like `CanopyButton`.
  static const double _pinnedHeight = 48;

  bool get _hasPinnedRow => onNewChat != null || onOpenSettings != null;

  /// Destinations reached from the pinned row, or from Settings, instead of a
  /// list row.
  static bool _hasNoRow(HomeTab tab) =>
      tab == HomeTab.chat ||
      tab == HomeTab.account ||
      settingsHomeTabs.contains(tab);

  /// Destinations listed under Agents: every row but the [contextHomeTabs],
  /// which follow the context row instead.
  static bool _isAgentRow(HomeTab tab) =>
      !_hasNoRow(tab) && !contextHomeTabs.contains(tab);

  /// Shared with the shell behind the rounded content card, so its exposed
  /// corners blend into the menu even beyond the panel's bounds.
  static Color backgroundColorOf(BuildContext context) {
    final theme = Theme.of(context);
    return theme.brightness == Brightness.dark
        ? Colors.black
        : theme.colorScheme.surface;
  }

  /// How far the top scrim reaches past the status bar, just enough to ease
  /// rows into the dimmed strip instead of cutting them off at its edge.
  static const double _topScrimOverhang = 16;

  @override
  Widget build(BuildContext context) {
    final background = backgroundColorOf(context);
    final insets = MediaQuery.paddingOf(context);
    return Material(
      key: const ValueKey('home-navigation-drawer'),
      // Pure black in dark mode, like the reference, so the panel reads as
      // the lowest layer under the tinted content card.
      color: background,
      // Rows scroll edge to edge, under the status and navigation bars; the
      // list pads its content by those insets instead.
      child: SafeArea(
        top: false,
        right: false,
        bottom: false,
        child: Stack(
          children: [
            Positioned.fill(
              // Ink from the selected row paints on the nearest Material,
              // so this one keeps it clipped to the scrolling list.
              child: Material(
                type: MaterialType.transparency,
                clipBehavior: Clip.hardEdge,
                child: _buildRows(context, insets),
              ),
            ),
            if (insets.top > 0)
              // Dims rows as they scroll under the status bar.
              Positioned(
                key: const ValueKey('home-navigation-drawer-top-scrim'),
                left: 0,
                right: 0,
                top: 0,
                height: insets.top + _topScrimOverhang,
                child: IgnorePointer(
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: [background, background.withValues(alpha: 0)],
                      ),
                    ),
                  ),
                ),
              ),
            if (_hasPinnedRow) ...[
              // Fades rows out as they scroll under the pinned buttons and
              // the navigation bar below them.
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                height: _pinnedHeight + _pinnedInset * 2 + insets.bottom,
                child: IgnorePointer(
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: [background.withValues(alpha: 0), background],
                      ),
                    ),
                  ),
                ),
              ),
              Positioned(
                left: _pinnedInset,
                right: _pinnedInset,
                bottom: _pinnedInset + insets.bottom,
                child: Row(
                  children: [
                    if (onNewChat case final onNewChat?)
                      _NewChatButton(onPressed: onNewChat),
                    const Spacer(),
                    if (onOpenSettings case final onOpenSettings?)
                      _SettingsButton(onPressed: onOpenSettings),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildRows(BuildContext context, EdgeInsets insets) {
    final theme = Theme.of(context);
    final colorScheme = theme.colorScheme;
    return ListView(
      // Starts below the status bar, and leaves room for the last row to
      // scroll clear of the pinned buttons and the navigation bar.
      padding: EdgeInsets.fromLTRB(
        8,
        insets.top,
        8,
        insets.bottom + (_hasPinnedRow ? _pinnedHeight + _pinnedInset * 2 : 16),
      ),
      children: [
        // The brand title is the first row, so it scrolls away with the list.
        Padding(
          key: const ValueKey('home-navigation-brand'),
          padding: const EdgeInsets.fromLTRB(12, 16, 12, 24),
          child: switch (Brand.wordmarkSvg) {
            final wordmark? => Align(
              alignment: AlignmentDirectional.centerStart,
              child: SvgPicture.string(
                wordmark,
                height: 36,
                semanticsLabel: Brand.shortName,
                colorFilter: ColorFilter.mode(
                  colorScheme.onSurface,
                  BlendMode.srcIn,
                ),
              ),
            ),
            null => Text(
              Brand.shortName,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.titleLarge?.copyWith(
                fontWeight: AppTypography.emphasisWeight,
                fontVariations: AppTypography.emphasisVariations,
              ),
            ),
          },
        ),
        ?contextRow,
        for (final tab in contextHomeTabs)
          if (tabs.contains(tab)) _tabRow(context, tab),
        if (computers case final computers?) ...[
          _SectionHeader(
            key: const ValueKey('home-computers-header'),
            label: 'Computers',
          ),
          for (final computer in computers)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: _ComputerRow(
                key: ValueKey('home-computer-${computer.id}'),
                computer: computer,
                onTap: onSelectComputer == null
                    ? null
                    : () => onSelectComputer!(computer.id),
              ),
            ),
          if (computers.isEmpty && onConnectComputer != null)
            HomeNavigationDrawerRow(
              key: const ValueKey('home-connect-computer'),
              glyph: CanopyGlyph.plusMedium,
              label: 'Connect a computer',
              selected: false,
              onTap: onConnectComputer!,
            ),
        ],
        if (tabs.any(_isAgentRow) && computers != null)
          const _SectionHeader(
            key: ValueKey('home-agents-header'),
            label: 'Agents',
          ),
        for (final tab in tabs)
          if (_isAgentRow(tab)) _tabRow(context, tab),
        if (onOpenBot case final onOpenBot? when tabs.contains(HomeTab.advisor))
          for (final bot
              in HomeOrchestratorDestination.maybeOf(context)?.bots ??
                  const <HomeBotDestination>[])
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: HomeNavigationDrawerRow(
                key: ValueKey('home-nav-bot-${bot.chat.key}'),
                glyph: CanopyGlyph.orbit,
                avatar: bot.glyph ?? const BotGlyphView.default_(),
                label: bot.name,
                selected: selectedTab == null && bot.chat.isCurrent(),
                onTap: () => onOpenBot(bot.chat),
              ),
            ),
      ],
    );
  }

  Widget _tabRow(BuildContext context, HomeTab tab) => Padding(
    padding: const EdgeInsets.only(bottom: 4),
    child: HomeNavigationDrawerRow(
      key: ValueKey('home-nav-${tab.name}'),
      glyph: glyphFor(tab),
      avatar: tab == HomeTab.advisor
          ? HomeOrchestratorDestination.maybeOf(context)?.glyph
          : null,
      label: labelFor(
        tab,
        orchestratorName: HomeOrchestratorDestination.maybeOf(context)?.name,
      ),
      selected: tab == selectedTab,
      onTap: () => onSelected(tab),
    ),
  );

  /// The destination's name, shared with Settings' rows for the
  /// [settingsHomeTabs]. The Orchestrator's is the selected computer's name
  /// for it, when known (CAN-10102).
  static String labelFor(HomeTab tab, {String? orchestratorName}) =>
      switch (tab) {
        HomeTab.activity => 'Timeline',
        HomeTab.usage => 'Statistics',
        HomeTab.members => 'Members',
        HomeTab.advisor => orchestratorDisplayName(orchestratorName),
        HomeTab.account => 'Settings',
        HomeTab.chat => 'Chat',
      };

  /// The destination's glyph, shared with Settings' rows for the
  /// [settingsHomeTabs].
  static CanopyGlyph glyphFor(HomeTab tab) => switch (tab) {
    HomeTab.activity => CanopyGlyph.electrocardiogram,
    HomeTab.usage => CanopyGlyph.stackedBarChart,
    HomeTab.members => CanopyGlyph.userGroup,
    HomeTab.advisor => CanopyGlyph.orbit,
    HomeTab.account => CanopyGlyph.settingsGear2,
    HomeTab.chat => CanopyGlyph.editBig,
  };
}

/// One destination row in the drawer: a design-system glyph on a tile and
/// an emphasized label. The current destination sits on an accent wash with
/// an accent tile.
class HomeNavigationDrawerRow extends StatelessWidget {
  const HomeNavigationDrawerRow({
    required this.glyph,
    required this.label,
    required this.selected,
    required this.onTap,
    this.avatar,
    super.key,
  });

  final CanopyGlyph glyph;

  /// A Bot avatar drawn in place of [glyph] and its tile, as a circle the
  /// tile's size: the Orchestrator's picked avatar (CAN-10020).
  final BotGlyphView? avatar;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final ink = selected ? colors['fg-accent'] : colors.foregroundSecondary;
    final icon = CanopyIcon(glyph: glyph, size: 20, tint: ink);
    final avatar = this.avatar;
    return _DrawerRowSurface(
      selected: selected,
      onTap: onTap,
      leading: avatar == null
          ? _DrawerGlyphTile(selected: selected, child: icon)
          : OrchestratorAvatar(avatar: avatar, size: _DrawerGlyphTile.side),
      title: label,
    );
  }
}

/// The drawer's row surface: a pressable rounded row with a 32px leading
/// tile, a title and an optional subtitle. Selection paints the accent wash
/// and is announced.
class _DrawerRowSurface extends StatelessWidget {
  const _DrawerRowSurface({
    required this.selected,
    required this.onTap,
    required this.leading,
    required this.title,
    this.subtitle,
  });

  final bool selected;
  final VoidCallback? onTap;
  final Widget leading;
  final String title;
  final String? subtitle;

  static const double _radius = 14;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final subtitle = this.subtitle;
    return Semantics(
      selected: selected,
      child: AnimatedContainer(
        duration: AppMotion.reduced(context)
            ? Duration.zero
            : AppMotion.standard,
        curve: AppMotion.ease,
        decoration: BoxDecoration(
          color: selected
              ? colors['bg-accent-muted']
              : colors['bg-accent-muted'].withValues(alpha: 0),
          borderRadius: BorderRadius.circular(_radius),
        ),
        child: CanopyPressable(
          onTap: onTap,
          pressedScale: 0.99,
          borderRadius: BorderRadius.circular(_radius),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 52),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              child: Row(
                children: [
                  leading,
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style:
                              (selected
                                      ? AppTypography.strongTitle
                                      : AppTypography.title)
                                  .copyWith(color: colors.foreground),
                        ),
                        if (subtitle != null)
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppTypography.bodySmall.copyWith(
                              color: colors.foregroundSecondary,
                            ),
                          ),
                      ],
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

/// A row's 32px leading tile: neutral at rest, accent when selected.
class _DrawerGlyphTile extends StatelessWidget {
  const _DrawerGlyphTile({required this.selected, required this.child});

  static const double side = 32;

  final bool selected;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: selected ? colors['bg-accent-muted'] : colors['bg-muted'],
        borderRadius: BorderRadius.circular(AppRadii.md + 1),
      ),
      child: SizedBox.square(
        dimension: side,
        child: Center(child: child),
      ),
    );
  }
}

/// A section heading above a group of menu rows.
class _SectionHeader extends StatelessWidget {
  const _SectionHeader({super.key, required this.label});
  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(12, 20, 12, 8),
    child: Semantics(
      header: true,
      child: Text(
        label,
        style: AppTypography.sectionHeading.copyWith(
          color: AppColors.of(context).foreground,
        ),
      ),
    ),
  );
}

/// One saved computer: its status dot, name and what it is doing. The
/// computer Home shows is highlighted.
class _ComputerRow extends StatelessWidget {
  const _ComputerRow({super.key, required this.computer, this.onTap});
  final HomeComputer computer;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => _DrawerRowSurface(
    selected: computer.selected,
    onTap: onTap,
    leading: _DrawerGlyphTile(
      selected: computer.selected,
      // The dot reserves a gap after itself; balance it to center the dot.
      child: Padding(
        padding: const EdgeInsetsDirectional.only(start: ComputerStatusDot.gap),
        child: ComputerStatusDot.ringed(status: computer.status),
      ),
    ),
    title: computer.name,
    subtitle: computer.detail,
  );
}

/// The drawer's pinned new-chat action, using the shared primary-action colors.
class _NewChatButton extends StatelessWidget {
  const _NewChatButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label = HomeNavigationDrawer.labelFor(HomeTab.chat);
    // One node named for the action; it carries the tap itself because
    // excluding the children also drops the InkWell's semantic action.
    return Semantics(
      button: true,
      label: 'New chat',
      onTap: onPressed,
      excludeSemantics: true,
      child: Material(
        key: const ValueKey('home-new-chat-button'),
        color: colors.accent,
        shape: const StadiumBorder(),
        elevation: 2,
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onPressed,
          child: SizedBox(
            height: HomeNavigationDrawer._pinnedHeight,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 20),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  CanopyIcon(
                    glyph: CanopyGlyph.editBig,
                    size: 20,
                    tint: colors.onAccent,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    label,
                    style: AppTypography.title.copyWith(color: colors.onAccent),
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

/// The drawer's pinned Settings button opens [HomeTab.account].
class _SettingsButton extends StatelessWidget {
  const _SettingsButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Tooltip(
      message: 'Settings',
      child: Material(
        key: const ValueKey('home-settings-button'),
        color: colors.surfaceRaised,
        shape: CircleBorder(side: BorderSide(color: colors.border)),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onPressed,
          child: SizedBox.square(
            dimension: HomeNavigationDrawer._pinnedHeight,
            child: Center(
              child: CanopyIcon(
                glyph: CanopyGlyph.settingsGear2,
                tint: colors.foreground,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
