import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/motion.dart';

/// A tappable surface that settles slightly inward while held and plays
/// [haptic] when tapped. It keeps [InkWell]'s semantics, focus and ripple,
/// clipped to [borderRadius]. Under Reduce Motion it does not scale.
class CanopyPressable extends StatefulWidget {
  const CanopyPressable({
    super.key,
    required this.child,
    required this.onTap,
    this.onLongPress,
    this.haptic = AppHaptic.selection,
    this.borderRadius = BorderRadius.zero,
    this.pressedScale = 0.97,
  });

  final Widget child;

  /// Null disables the surface.
  final VoidCallback? onTap;
  final VoidCallback? onLongPress;
  final AppHaptic haptic;
  final BorderRadius borderRadius;

  /// Rows that span the screen use a smaller inset (0.99) than cards.
  final double pressedScale;

  @override
  State<CanopyPressable> createState() => _CanopyPressableState();
}

class _CanopyPressableState extends State<CanopyPressable> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final onTap = widget.onTap;
    final scale = _down && !AppMotion.reduced(context)
        ? widget.pressedScale
        : 1.0;
    return AnimatedScale(
      scale: scale,
      duration: AppMotion.quick,
      curve: AppMotion.ease,
      child: Material(
        type: MaterialType.transparency,
        borderRadius: widget.borderRadius,
        clipBehavior: Clip.antiAlias,
        // InkWell adds the tap action but not the role; screen readers
        // announce a tappable card or row as a button.
        child: Semantics(
          button: onTap != null,
          child: InkWell(
            borderRadius: widget.borderRadius,
            onTap: onTap == null
                ? null
                : () {
                    unawaited(widget.haptic.play());
                    onTap();
                  },
            onLongPress: widget.onLongPress,
            onHighlightChanged: (down) => setState(() => _down = down),
            child: widget.child,
          ),
        ),
      ),
    );
  }
}
