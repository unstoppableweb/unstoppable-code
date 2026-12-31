import 'package:flutter/material.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/design_tokens.dart';

final class AppTheme {
  AppTheme._();

  static ThemeData get light => _theme(Brightness.light, Brand.light);
  static ThemeData get dark => _theme(Brightness.dark, Brand.dark);

  static ThemeData _theme(Brightness brightness, BrandColors c) {
    return ThemeData(
      useMaterial3: true,
      fontFamily: AppTypography.sansFamily,
      textTheme: AppTypography.textTheme,
      primaryTextTheme: AppTypography.textTheme,
      tooltipTheme: TooltipThemeData(
        textStyle: AppTypography.bodySmall.copyWith(
          color: brightness == Brightness.dark ? Colors.black : Colors.white,
        ),
      ),
      colorScheme: _scheme(brightness, c),
      extensions: [
        brightness == Brightness.dark ? AppColors.dark : AppColors.light,
        brightness == Brightness.dark ? StatusColors.dark : StatusColors.light,
      ],
      scaffoldBackgroundColor: c.background,
      cardTheme: CardThemeData(
        elevation: 0,
        margin: EdgeInsets.zero,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.all(Radius.circular(Brand.radius)),
        ),
      ),
      chipTheme: const ChipThemeData(
        labelPadding: EdgeInsets.symmetric(horizontal: 4),
        padding: EdgeInsets.symmetric(horizontal: 6, vertical: 0),
      ),
      appBarTheme: const AppBarThemeData(
        centerTitle: false,
        scrolledUnderElevation: 1,
      ),
    );
  }

  static ColorScheme _scheme(Brightness brightness, BrandColors c) {
    final semantic = brightness == Brightness.dark
        ? Brand.darkSemanticColors
        : Brand.lightSemanticColors;
    return ColorScheme.fromSeed(
      seedColor: c.primary,
      brightness: brightness,
    ).copyWith(
      primary: c.primary,
      onPrimary: c.onPrimary,
      secondary: c.secondary,
      onSecondary: c.onSecondary,
      tertiary: semantic['fg-special'],
      onTertiary: brightness == Brightness.dark
          ? semantic['bg-base']
          : semantic['fg-emphasis'],
      tertiaryContainer: semantic['bg-special-muted'],
      onTertiaryContainer: semantic['fg-special'],
      surface: c.surface,
      onSurface: c.onSurface,
      surfaceContainerHighest: c.surfaceContainerHighest,
      onSurfaceVariant: c.onSurfaceVariant,
      outline: c.outline,
      error: c.error,
      onError: c.onError,
    );
  }
}
