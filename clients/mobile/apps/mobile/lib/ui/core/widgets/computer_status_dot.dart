import 'package:flutter/material.dart';
import 'package:mobile/ui/core/status_colors.dart';

enum ComputerLinkStatus {
  connected('Connected'),
  connecting('Connecting'),
  offline('Offline'),
  notConnected('Not connected');

  const ComputerLinkStatus(this.label);

  final String label;
}

class ComputerStatusDot extends StatelessWidget {
  const ComputerStatusDot({super.key, required this.status}) : _ringed = false;

  const ComputerStatusDot.ringed({super.key, required this.status})
    : _ringed = true;

  final ComputerLinkStatus status;
  final bool _ringed;

  static const double size = 8, gap = 6;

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
