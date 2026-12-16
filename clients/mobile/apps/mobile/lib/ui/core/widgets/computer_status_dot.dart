import 'package:flutter/material.dart';
import 'package:mobile/ui/core/status_colors.dart';

/// A computer's connection, as its status dot shows it.
enum ComputerLinkStatus {
  connected('Connected'),
  connecting('Connecting'),
  offline('Offline'),
  notConnected('Not connected');

  const ComputerLinkStatus(this.label);

  /// What a screen reader announces for the dot.
  final String label;
}

/// A fixed-size dot beside the computer's name. Only its color changes with
/// the connection, so the name never moves while it connects.
class ComputerStatusDot extends StatelessWidget {
  const ComputerStatusDot({super.key, required this.status}) : _ringed = false;

  /// The dot inside a soft ring of its own color, as the top bar's computer
  /// chip draws it.
  const ComputerStatusDot.ringed({super.key, required this.status})
    : _ringed = true;

  final ComputerLinkStatus status;
  final bool _ringed;

  /// The dot and the gap after it.
  static const double size = 8, gap = 6;

  /// The ring around a [ComputerStatusDot.ringed] dot.
  static const double ringSize = 14;

  @override
  Widget build(BuildContext context) {
    final colors = StatusColors.of(context);
    final color = switch (status) {
      ComputerLinkStatus.connected => colors.success,
      ComputerLinkStatus.connecting => colors.warning,
      ComputerLinkStatus.offline => colors.destructive,
      ComputerLinkStatus.notConnected => colors.quaternary,
    };
    final dot = DecoratedBox(
      key: const ValueKey('computer-status-dot'),
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      child: const SizedBox.square(dimension: size),
    );
    return Semantics(
      label: status.label,
      child: Padding(
        padding: const EdgeInsetsDirectional.only(end: gap),
        child: _ringed
            ? DecoratedBox(
                decoration: BoxDecoration(
                  color: color.withValues(alpha: 0.22),
                  shape: BoxShape.circle,
                ),
                child: SizedBox.square(
                  dimension: ringSize,
                  child: Center(child: dot),
                ),
              )
            : dot,
      ),
    );
  }
}
