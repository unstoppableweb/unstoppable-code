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
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'home_waiting_count.dart';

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
    this.decisionsWaiting = 0,
    super.key,
  });

  final List<HomeTab> tabs;

  final Widget? contextRow;

  final HomeTab? selectedTab;
  final ValueChanged<HomeTab> onSelected;

  final List<HomeComputer>? computers;

  final ValueChanged<String>? onSelectComputer;

  final VoidCallback? onConnectComputer;

  final VoidCallback? onNewChat;

  final VoidCallback? onOpenSettings;

  final int decisionsWaiting;

  static const double _pinnedInset = 32;

  static const double _pinnedHeight = 48;

  bool get _hasPinnedRow => onNewChat != null || onOpenSettings != null;

  static Color backgroundColorOf(BuildContext context) {
    final theme = Theme.of(context);
    return theme.brightness == Brightness.dark
        ? Colors.black
        : theme.colorScheme.surface;
  }

  static const double _topScrimOverhang = 16;

  @override
  Widget build(BuildContext context) {
    final background = backgroundColorOf(context);
    final insets = MediaQuery.paddingOf(context);
    return Material(
      key: const ValueKey('home-navigation-drawer'),
      color: background,
      child: SafeArea(
        top: false,
        right: false,
        bottom: false,
        child: Stack(
          children: [
            Positioned.fill(
              child: Material(
                type: MaterialType.transparency,
                clipBehavior: Clip.hardEdge,
                child: _buildRows(context, insets),
              ),
            ),
            if (insets.top > 0)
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
      padding: EdgeInsets.fromLTRB(
        8,
        insets.top,
        8,
        insets.bottom + (_hasPinnedRow ? _pinnedHeight + _pinnedInset * 2 : 16),
      ),
      children: [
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
        for (final tab in [...contextHomeTabs, ...accountHomeTabs])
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
      ],
    );
  }

  Widget _tabRow(BuildContext context, HomeTab tab) => Padding(
    padding: const EdgeInsets.only(bottom: 4),
    child: HomeNavigationDrawerRow(
      key: ValueKey('home-nav-${tab.name}'),
      glyph: glyphFor(tab),
      label: labelFor(tab),
      selected: tab == selectedTab,
      count: tab == HomeTab.decisions ? decisionsWaiting : 0,
      onTap: () => onSelected(tab),
    ),
  );

  static String labelFor(HomeTab tab, {String? orchestratorName}) =>
      switch (tab) {
        HomeTab.activity => 'Timeline',
        HomeTab.usage => 'Statistics',
        HomeTab.decisions => 'Decisions',
        HomeTab.artifacts => 'Artifacts',
        HomeTab.members => 'Members',
        HomeTab.advisor => orchestratorDisplayName(orchestratorName),
        HomeTab.account => 'Settings',
        HomeTab.chat => 'Chat',
      };

  static CanopyGlyph glyphFor(HomeTab tab) => switch (tab) {
    HomeTab.activity => CanopyGlyph.electrocardiogram,
    HomeTab.usage => CanopyGlyph.stackedBarChart,
    HomeTab.decisions => CanopyGlyph.squareChecklist,
    HomeTab.artifacts => CanopyGlyph.files,
    HomeTab.members => CanopyGlyph.userGroup,
    HomeTab.advisor => CanopyGlyph.orbit,
    HomeTab.account => CanopyGlyph.settingsGear2,
    HomeTab.chat => CanopyGlyph.editBig,
  };
}

class HomeNavigationDrawerRow extends StatelessWidget {
  const HomeNavigationDrawerRow({
    required this.glyph,
    required this.label,
    required this.selected,
    required this.onTap,
    this.count = 0,
    super.key,
  });

  final CanopyGlyph glyph;
  final String label;
  final bool selected;
  final int count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final ink = selected ? colors['fg-accent'] : colors.foregroundSecondary;
    final icon = CanopyIcon(glyph: glyph, size: 20, tint: ink);
    return _DrawerRowSurface(
      selected: selected,
      onTap: onTap,
      leading: _DrawerGlyphTile(selected: selected, child: icon),
      title: label,
      trailing: count > 0 ? HomeWaitingCount(count: count) : null,
    );
  }
}

class _DrawerRowSurface extends StatelessWidget {
  const _DrawerRowSurface({
    required this.selected,
    required this.onTap,
    required this.leading,
    required this.title,
    this.subtitle,
    this.trailing,
  });

  final bool selected;
  final VoidCallback? onTap;
  final Widget leading;
  final String title;
  final String? subtitle;
  final Widget? trailing;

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
                  if (trailing case final trailing?) ...[
                    const SizedBox(width: 8),
                    trailing,
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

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
      child: Padding(
        padding: const EdgeInsetsDirectional.only(start: ComputerStatusDot.gap),
        child: ComputerStatusDot.ringed(status: computer.status),
      ),
    ),
    title: computer.name,
    subtitle: computer.detail,
  );
}

class _NewChatButton extends StatelessWidget {
  const _NewChatButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label = HomeNavigationDrawer.labelFor(HomeTab.chat);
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
