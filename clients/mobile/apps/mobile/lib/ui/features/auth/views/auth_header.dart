import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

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

class AuthError extends StatelessWidget {
  const AuthError(this.message, {this.textAlign, super.key});
  final String message;
  final TextAlign? textAlign;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Text(
      message,
      style: AppTypography.body.copyWith(
        color: AppColors.of(context)['fg-destructive'],
      ),
      textAlign: textAlign,
    ),
  );
}
