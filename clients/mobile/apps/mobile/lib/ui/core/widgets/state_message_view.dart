import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';

class StateMessageView extends StatelessWidget {
  const StateMessageView({
    required this.glyph,
    required this.title,
    this.message,
    this.actionLabel,
    this.onAction,
    this.onRetry,
    this.retryLabel = 'Retry',
    this.scrollable = true,
    super.key,
  });

  final CanopyGlyph glyph;

  final String title;

  final String? message;

  final String? actionLabel;

  final VoidCallback? onAction;

  final Future<void> Function()? onRetry;

  final String retryLabel;

  final bool scrollable;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final actionLabel = this.actionLabel;
    final onAction = this.onAction;
    final onRetry = this.onRetry;
    final message = this.message;

    final children = <Widget>[
      CanopyIcon(
        glyph: glyph,
        size: 48,
        tint: theme.colorScheme.onSurfaceVariant,
      ),
      const SizedBox(height: 16),
      Text(
        title,
        style: theme.textTheme.titleMedium,
        textAlign: TextAlign.center,
      ),
      if (message != null && message.isNotEmpty) ...[
        const SizedBox(height: 8),
        Text(
          message,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurfaceVariant,
          ),
          textAlign: TextAlign.center,
        ),
      ],
      if (onAction != null && actionLabel != null) ...[
        const SizedBox(height: 24),
        FilledButton.tonal(onPressed: onAction, child: Text(actionLabel)),
      ] else if (onRetry != null) ...[
        const SizedBox(height: 24),
        FilledButton.tonal(onPressed: () => onRetry(), child: Text(retryLabel)),
      ],
    ];

    final content = Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 24),
        child: Column(mainAxisSize: MainAxisSize.min, children: children),
      ),
    );

    if (!scrollable) return content;

    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: constraints.maxHeight),
          child: content,
        ),
      ),
    );
  }
}
