import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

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
