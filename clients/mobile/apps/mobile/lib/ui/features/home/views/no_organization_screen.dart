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
import 'package:mobile/ui/features/members/view_models/incoming_invitations_view_model.dart';
import 'package:mobile/ui/features/members/views/widgets/incoming_invitation_card.dart';
import 'package:mobile/ui/features/organizations/views/create_organization_flow.dart';

class NoOrganizationScreen extends StatefulWidget {
  const NoOrganizationScreen({super.key});

  @override
  State<NoOrganizationScreen> createState() => _NoOrganizationScreenState();
}

class _NoOrganizationScreenState extends State<NoOrganizationScreen>
    with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    unawaited(context.read<IncomingInvitationsViewModel>().load());
  }

  @override
  Widget build(BuildContext context) {
    final viewModel = context.watch<IncomingInvitationsViewModel>();

    final Widget body;
    if (viewModel.hasInvitations) {
      body = _InvitationsView(viewModel: viewModel);
    } else if (viewModel.isLoading && !viewModel.hasLoaded) {
      body = const Center(child: CircularProgressIndicator());
    } else {
      body = _NoOrganizationExplainer(
        invitationsUnavailable: viewModel.error != null,
        onRetryInvitations: viewModel.load,
      );
    }

    return CanopyScaffold(
      appBar: CanopyAppBar(
        leading: HomeMenuButton.maybeOf(context, designSystem: true),
        content: const Text('Members'),
      ),
      body: Builder(
        builder: (context) => RefreshIndicator(
          edgeOffset: CanopyScaffold.contentPaddingOf(context).top,
          onRefresh: viewModel.load,
          child: body,
        ),
      ),
    );
  }
}

Future<void> _refreshActiveOrg(BuildContext context) =>
    context.read<AuthViewModel>().refreshActiveOrg();

Future<void> _createOrganization(BuildContext context) =>
    promptCreateOrganization(context);

class _InvitationsView extends StatelessWidget {
  const _InvitationsView({required this.viewModel});

  final IncomingInvitationsViewModel viewModel;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding:
          CanopyScaffold.contentPaddingOf(context) +
          const EdgeInsets.fromLTRB(20, 16, 20, 24),
      children: [
        Semantics(
          header: true,
          child: Text(
            'Join an organization',
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          'You have a pending invitation. Accept it to join and start using '
          'your organization.',
          style: AppTypography.bodyLarge.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
        const SizedBox(height: 16),
        for (final invite in viewModel.invitations)
          IncomingInvitationCard(
            invite: invite,
            busy: viewModel.isBusy,
            onAccept: () async {
              await viewModel.accept(invite.id);
              if (!context.mounted) return;
              await _refreshActiveOrg(context);
            },
            onDecline: () => viewModel.decline(invite.id),
          ),
        const SizedBox(height: 16),
        CanopyButton(
          label: 'Create an organization instead',
          variant: CanopyButtonVariant.inline,
          onPressed: () => unawaited(_createOrganization(context)),
        ),
      ],
    );
  }
}

class _NoOrganizationExplainer extends StatelessWidget {
  const _NoOrganizationExplainer({
    required this.invitationsUnavailable,
    required this.onRetryInvitations,
  });

  final bool invitationsUnavailable;

  final Future<void> Function() onRetryInvitations;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return LayoutBuilder(
      builder: (context, viewport) => SingleChildScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: CanopyScaffold.contentPaddingOf(context),
        child: ConstrainedBox(
          constraints: BoxConstraints(
            minHeight:
                (viewport.maxHeight -
                        CanopyScaffold.contentPaddingOf(context).vertical)
                    .clamp(0, double.infinity),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: ProjectGlyphTile(
                    glyph: CanopyGlyph.buildings,
                    tint: ProjectTint.of(context, colors.accent),
                    size: 48,
                  ),
                ),
                const SizedBox(height: 20),
                Semantics(
                  header: true,
                  child: Text(
                    'No organization',
                    style: AppTypography.largeTitle.copyWith(
                      color: colors.foreground,
                    ),
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  'Organizations let you share activity, usage and members '
                  'with a team. Create one, or ask an owner to invite you. '
                  'The rest of the app works without one.',
                  style: AppTypography.bodyLarge.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
                const SizedBox(height: 28),
                CanopyButton(
                  label: 'Create an organization',
                  expand: true,
                  onPressed: () => unawaited(_createOrganization(context)),
                ),
                if (invitationsUnavailable) ...[
                  const SizedBox(height: 24),
                  Text(
                    "We couldn't check for pending invitations.",
                    style: AppTypography.body.copyWith(
                      color: colors['fg-destructive'],
                    ),
                  ),
                  Align(
                    alignment: AlignmentDirectional.centerStart,
                    child: CanopyButton(
                      label: 'Retry',
                      variant: CanopyButtonVariant.inline,
                      onPressed: () => unawaited(onRetryInvitations()),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
