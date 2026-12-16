import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// The top of a sign-in step: one large title and the line under it.
class AuthHeader extends StatelessWidget {
  const AuthHeader({super.key, required this.title, this.lead});
  final String title;
  final String? lead;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          header: true,
          child: Text(
            title,
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        if (lead case final lead?) ...[
          const SizedBox(height: 8),
          Text(
            lead,
            style: AppTypography.bodyLarge.copyWith(
              color: colors.foregroundSecondary,
            ),
          ),
        ],
      ],
    );
  }
}

/// An inline error under a sign-in step's header.
class AuthError extends StatelessWidget {
  const AuthError(this.message, {super.key});
  final String message;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Text(
      message,
      style: AppTypography.body.copyWith(
        color: AppColors.of(context)['fg-destructive'],
      ),
    ),
  );
}
