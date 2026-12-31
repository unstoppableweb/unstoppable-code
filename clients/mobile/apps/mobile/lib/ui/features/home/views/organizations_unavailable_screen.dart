import 'dart:async';

import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'package:provider/provider.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';

class OrganizationsUnavailableScreen extends StatelessWidget {
  const OrganizationsUnavailableScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyScaffold(
      appBar: CanopyAppBar(
        leading: HomeMenuButton.maybeOf(context, designSystem: true),
        content: const Text('Members'),
      ),
      body: Builder(
        builder: (context) => SingleChildScrollView(
          padding:
              CanopyScaffold.contentPaddingOf(context) +
              const EdgeInsets.fromLTRB(20, 16, 20, 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: ProjectGlyphTile(
                  glyph: CanopyGlyph.cloud,
                  tint: ProjectTint.of(context, null),
                  size: 48,
                ),
              ),
              const SizedBox(height: 20),
              Semantics(
                header: true,
                child: Text(
                  "Couldn't load your organizations",
                  style: AppTypography.largeTitle.copyWith(
                    color: colors.foreground,
                  ),
                ),
              ),
              const SizedBox(height: 8),
              Text(
                'Check your connection and try again.',
                style: AppTypography.bodyLarge.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
              const SizedBox(height: 28),
              const _RetryButton(),
            ],
          ),
        ),
      ),
    );
  }
}

class _RetryButton extends StatelessWidget {
  const _RetryButton();

  @override
  Widget build(BuildContext context) {
    final isLoading = context.select<AuthViewModel, bool>(
      (auth) => auth.isLoadingOrganizations,
    );
    return CanopyButton(
      label: 'Retry',
      expand: true,
      loading: isLoading,
      onPressed: () => unawaited(_retry(context)),
    );
  }

  Future<void> _retry(BuildContext context) async {
    final auth = context.read<AuthViewModel>();
    final messenger = ScaffoldMessenger.of(context);
    await auth.refreshActiveOrg();
    if (!auth.organizationsLoadFailed) return;
    messenger.showSnackBar(
      const SnackBar(content: Text("Still couldn't load your organizations.")),
    );
  }
}
