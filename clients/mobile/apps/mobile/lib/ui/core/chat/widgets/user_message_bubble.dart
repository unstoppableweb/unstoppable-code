import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// The person's own message: a filled accent-tinted bubble on the trailing
/// side, at most [maxWidthFactor] of the transcript's width. The corner
/// nearest the composer stays tight so the bubble points at who sent it.
/// Everything the agent writes stays open text on the page, so the two
/// voices read apart at a glance. Typed messages, spoken turns and messages a
/// watcher posted for the person all use it; [color] overrides the accent
/// tint, as a watcher's info tint does.
class UserMessageBubble extends StatelessWidget {
  const UserMessageBubble({super.key, required this.child, this.color});

  static const double maxWidthFactor = 0.86;
  static const double _radius = AppRadii.xxl;
  static const double _tightRadius = 6;

  final Widget child;
  final Color? color;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => Align(
      alignment: AlignmentDirectional.centerEnd,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: constraints.maxWidth * maxWidthFactor,
        ),
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: color ?? AppColors.of(context)['bg-accent-muted'],
            borderRadius: const BorderRadiusDirectional.only(
              topStart: Radius.circular(_radius),
              topEnd: Radius.circular(_radius),
              bottomStart: Radius.circular(_radius),
              bottomEnd: Radius.circular(_tightRadius),
            ).resolve(Directionality.of(context)),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: child,
          ),
        ),
      ),
    ),
  );
}
