import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';

/// The phone's raised surface: `surfaceRaised` at [AppRadii.xxl] on the page
/// `background`. Light mode lifts it with a soft two-layer shadow; dark mode
/// draws a hairline instead, since shadows disappear on near-black.
///
/// [edge] replaces the resting edge with a role color for a card that needs
/// the person (Needs you). With [onTap] the whole card is one
/// [CanopyPressable].
class CanopyCard extends StatelessWidget {
  const CanopyCard({
    super.key,
    required this.child,
    this.onTap,
    this.onLongPress,
    this.haptic = AppHaptic.selection,
    this.edge,
    this.radius = AppRadii.xxl,
  });

  final Widget child;
  final VoidCallback? onTap;
  final VoidCallback? onLongPress;
  final AppHaptic haptic;
  final Color? edge;
  final double radius;

  /// The resting elevation shared by cards and floating docks.
  static List<BoxShadow> shadow(BuildContext context, {bool raised = false}) {
    if (Theme.of(context).brightness == Brightness.dark) return const [];
    final ink = AppColors.of(context).foreground;
    return [
      BoxShadow(
        color: ink.withValues(alpha: 0.06),
        blurRadius: 2,
        offset: const Offset(0, 1),
      ),
      BoxShadow(
        color: ink.withValues(alpha: raised ? 0.22 : 0.10),
        blurRadius: raised ? 28 : 14,
        spreadRadius: raised ? -10 : -6,
        offset: Offset(0, raised ? 10 : 4),
      ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final borderRadius = BorderRadius.circular(radius);
    final edge = this.edge;
    final decorated = DecoratedBox(
      decoration: BoxDecoration(
        color: colors.surfaceRaised,
        borderRadius: borderRadius,
        boxShadow: shadow(context),
        border: edge != null
            ? Border.all(color: edge)
            : dark
            ? Border.all(color: colors.border)
            : null,
      ),
      child: onTap == null && onLongPress == null
          ? ClipRRect(borderRadius: borderRadius, child: child)
          : CanopyPressable(
              onTap: onTap,
              onLongPress: onLongPress,
              haptic: haptic,
              borderRadius: borderRadius,
              child: child,
            ),
    );
    return decorated;
  }
}
