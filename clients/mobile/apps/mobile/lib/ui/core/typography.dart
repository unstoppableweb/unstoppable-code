import 'package:flutter/material.dart';

abstract final class AppTypography {
  static const sansFamily = 'Inter';
  static const monoFamily = 'JetBrainsMono';
  static const regularWeight = FontWeight.w400;
  static const emphasisWeight = FontWeight.w500;
  static const regularVariations = [FontVariation('wght', 400)];
  static const emphasisVariations = [FontVariation('wght', 450)];
  static const features = [FontFeature('rlig'), FontFeature('calt')];

  static const regular = TextStyle(
    fontFamily: sansFamily,
    fontWeight: regularWeight,
    fontVariations: regularVariations,
    fontFeatures: features,
  );
  static const emphasis = TextStyle(
    fontFamily: sansFamily,
    fontWeight: emphasisWeight,
    fontVariations: emphasisVariations,
    fontFeatures: features,
  );

  static final heading = emphasis.copyWith(fontSize: 20, height: 28 / 20);
  static final title = emphasis.copyWith(fontSize: 16, height: 24 / 16);
  static final sectionLabel = emphasis.copyWith(fontSize: 14, height: 20 / 14);
  static final compactLabel = emphasis.copyWith(fontSize: 13, height: 18 / 13);
  static final bodyLarge = regular.copyWith(fontSize: 16, height: 24 / 16);
  static final settingsHeading = bodyLarge.copyWith(
    fontWeight: FontWeight.bold,
    fontVariations: const [FontVariation('wght', 700)],
  );
  static final body = regular.copyWith(fontSize: 14, height: 20 / 14);

  static const strongVariations = [FontVariation('wght', 650)];
  static const heavyVariations = [FontVariation('wght', 720)];
  static const strong = TextStyle(
    fontFamily: sansFamily,
    fontWeight: FontWeight.w600,
    fontVariations: strongVariations,
    fontFeatures: features,
  );
  static const heavy = TextStyle(
    fontFamily: sansFamily,
    fontWeight: FontWeight.w700,
    fontVariations: heavyVariations,
    fontFeatures: features,
  );

  static final largeTitle = heavy.copyWith(
    fontSize: 30,
    height: 36 / 30,
    letterSpacing: -0.6,
  );

  static final sectionHeading = heavy.copyWith(
    fontSize: 17,
    height: 22 / 17,
    letterSpacing: -0.17,
  );

  static final strongTitle = strong.copyWith(fontSize: 15, height: 20 / 15);

  static final overline = heavy.copyWith(
    fontSize: 12,
    height: 16 / 12,
    letterSpacing: 0.4,
  );

  static final captionDisplay = strong.copyWith(
    fontSize: 22,
    height: 29 / 22,
    letterSpacing: -0.2,
  );
  static final bodySmall = regular.copyWith(fontSize: 13, height: 18 / 13);
  static final code = bodySmall.copyWith(
    fontFamily: monoFamily,
    height: 20 / 13,
  );

  static final textTheme = TextTheme(
    displayLarge: heading,
    displayMedium: heading,
    displaySmall: heading,
    headlineLarge: heading,
    headlineMedium: heading,
    headlineSmall: heading,
    titleLarge: heading,
    titleMedium: title,
    titleSmall: sectionLabel,
    bodyLarge: bodyLarge,
    bodyMedium: body,
    bodySmall: bodySmall,
    labelLarge: sectionLabel,
    labelMedium: compactLabel,
    labelSmall: compactLabel,
  );
}
