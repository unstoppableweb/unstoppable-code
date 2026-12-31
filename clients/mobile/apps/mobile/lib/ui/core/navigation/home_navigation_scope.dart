import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';

import 'home_back_handlers.dart';

class HomeNavigationScope extends InheritedWidget {
  const HomeNavigationScope({
    required this.openDrawer,
    required super.child,
    this.goBack,
    this.backHandlers,
    this.contentVisible = true,
    this.openOrchestrator,
    super.key,
  });

  final VoidCallback openDrawer;
  final HomeBackHandlers? backHandlers;

  final bool contentVisible;

  final VoidCallback? goBack;

  final VoidCallback? openOrchestrator;

  static HomeNavigationScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeNavigationScope>();

  @override
  bool updateShouldNotify(HomeNavigationScope oldWidget) =>
      openDrawer != oldWidget.openDrawer ||
      goBack != oldWidget.goBack ||
      openOrchestrator != oldWidget.openOrchestrator ||
      contentVisible != oldWidget.contentVisible ||
      backHandlers != oldWidget.backHandlers;
}

class HomeMenuButton extends StatelessWidget {
  const HomeMenuButton({super.key, this.designSystem = false});

  final bool designSystem;

  static Widget? maybeOf(BuildContext context, {bool designSystem = false}) =>
      HomeNavigationScope.maybeOf(context) == null ||
          ModalRoute.isFirstOf(context) == false ||
          (HomeRailPresentation.of(context) &&
              HomeNavigationScope.maybeOf(context)?.goBack == null)
      ? null
      : HomeMenuButton(designSystem: designSystem);

  @override
  Widget build(BuildContext context) {
    final scope = HomeNavigationScope.maybeOf(context);
    assert(scope != null, 'HomeMenuButton requires HomeNavigationScope');
    if (scope?.goBack case final goBack?) {
      final tooltip = MaterialLocalizations.of(context).backButtonTooltip;
      return designSystem
          ? CanopyIconButton(
              key: const ValueKey('home-back-button'),
              glyph: CanopyGlyph.arrowLeft,
              tooltip: tooltip,
              onPressed: goBack,
            )
          : IconButton(
              key: const ValueKey('home-back-button'),
              icon: const BackButtonIcon(),
              tooltip: tooltip,
              onPressed: goBack,
            );
    }
    if (designSystem) {
      return CanopyIconButton(
        key: const ValueKey('home-menu-button'),
        glyph: CanopyGlyph.barsThree,
        tooltip: 'Open navigation menu',
        onPressed: scope?.openDrawer,
      );
    }
    return IconButton(
      key: const ValueKey('home-menu-button'),
      icon: const Icon(Icons.menu),
      tooltip: 'Open navigation menu',
      onPressed: scope?.openDrawer,
    );
  }
}

class HomeRailPresentation extends InheritedWidget {
  const HomeRailPresentation({super.key, required super.child});
  static bool of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeRailPresentation>() !=
      null;
  @override
  bool updateShouldNotify(HomeRailPresentation oldWidget) => false;
}
