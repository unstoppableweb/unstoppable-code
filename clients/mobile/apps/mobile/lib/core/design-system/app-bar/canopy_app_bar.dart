import 'dart:math' as math;
import 'dart:ui';

import '../icon-button/canopy_icon_button.dart';
import '../icon/canopy_glyph.dart';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile/ui/core/design_tokens.dart';

class CanopyAppBar extends StatelessWidget {
  const CanopyAppBar({
    super.key,
    required this.content,
    this.subtitle,
    this.leading,
    this.automaticallyImplyLeading = false,
    this.trailing,
    this.toolbarHeight = defaultToolbarHeight,
    this.actionExtent = 48,
    this.blurSigma = 1.5,
  });

  final Widget content;

  final Widget? subtitle;
  final Widget? leading;
  final bool automaticallyImplyLeading;
  final Widget? trailing;

  final double toolbarHeight;

  final double actionExtent;

  final double blurSigma;

  static const fadeHeight = 8.0;

  static const defaultToolbarHeight = 56.0;

  static const grownFadeExtent = 24.0;

  static const maxScrimAlpha = 0.95;

  double _toolbarHeight(BuildContext context) {
    if (subtitle == null) return toolbarHeight;
    final typography = Theme.of(context).textTheme;
    final scaler = MediaQuery.textScalerOf(context);
    double lineHeight(TextStyle style) =>
        scaler.scale(style.fontSize!) * (style.height ?? 1);
    return math.max(
      toolbarHeight,
      lineHeight(typography.titleMedium!) +
          lineHeight(typography.bodySmall!) +
          8,
    );
  }

  double get _fadeExtent =>
      toolbarHeight > defaultToolbarHeight ? grownFadeExtent : 0;

  double height(BuildContext context) =>
      MediaQuery.paddingOf(context).top + _toolbarHeight(context) + _fadeExtent;

  static const _edgePadding = 8.0;
  static const _contentPadding = 8.0;

  double contentWidth(BuildContext context) =>
      MediaQuery.sizeOf(context).width -
      MediaQuery.paddingOf(context).horizontal -
      2 * (_edgePadding + actionExtent + _contentPadding);

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final padding = MediaQuery.paddingOf(context);
    final barHeight = height(context);
    final holdStop = _fadeExtent == 0
        ? 0.5
        : (barHeight - _fadeExtent) / barHeight;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value:
          (Theme.of(context).brightness == Brightness.dark
                  ? SystemUiOverlayStyle.light
                  : SystemUiOverlayStyle.dark)
              .copyWith(
                statusBarColor: Colors.transparent,
                systemStatusBarContrastEnforced: false,
              ),
      child: SizedBox(
        height: barHeight,
        child: Stack(
          children: [
            Positioned.fill(
              child: IgnorePointer(
                child: ClipRect(
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      if (blurSigma > 0)
                        BackdropFilter(
                          filter: ImageFilter.blur(
                            sigmaX: blurSigma,
                            sigmaY: blurSigma,
                          ),
                          child: const SizedBox.expand(),
                        ),
                      DecoratedBox(
                        decoration: BoxDecoration(
                          gradient: LinearGradient(
                            begin: Alignment.topCenter,
                            end: Alignment.bottomCenter,
                            colors: [
                              colors.background.withValues(
                                alpha: maxScrimAlpha,
                              ),
                              colors.background.withValues(
                                alpha: maxScrimAlpha,
                              ),
                              colors.background.withValues(alpha: 0),
                            ],
                            stops: [0, holdStop, 1],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            Padding(
              padding: EdgeInsets.fromLTRB(
                _edgePadding + padding.left,
                padding.top,
                _edgePadding + padding.right,
                0,
              ),
              child: SizedBox(
                height: _toolbarHeight(context),
                child: Row(
                  children: [
                    SizedBox(
                      width: actionExtent,
                      child: Center(
                        child:
                            leading ??
                            (automaticallyImplyLeading &&
                                    Navigator.of(context).canPop()
                                ? CanopyIconButton(
                                    glyph: CanopyGlyph.arrowLeft,
                                    tooltip: MaterialLocalizations.of(
                                      context,
                                    ).backButtonTooltip,
                                    onPressed: () =>
                                        Navigator.of(context).maybePop(),
                                  )
                                : null),
                      ),
                    ),
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: _contentPadding,
                        ),
                        child: DefaultTextStyle(
                          style: Theme.of(context).textTheme.titleMedium!
                              .copyWith(color: colors.foreground),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          textAlign: TextAlign.center,
                          child: Center(
                            child: subtitle == null
                                ? content
                                : Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      content,
                                      DefaultTextStyle(
                                        style: Theme.of(context)
                                            .textTheme
                                            .bodySmall!
                                            .copyWith(
                                              color: colors.foregroundSecondary,
                                            ),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        textAlign: TextAlign.center,
                                        child: subtitle!,
                                      ),
                                    ],
                                  ),
                          ),
                        ),
                      ),
                    ),
                    SizedBox(
                      width: actionExtent,
                      child: Center(child: trailing),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
