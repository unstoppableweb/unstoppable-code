import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/auth_header.dart';
import 'package:provider/provider.dart';

/// A failed validation does not grant access or discard the saved session.
class SessionRecoveryScreen extends StatefulWidget {
  const SessionRecoveryScreen({super.key});

  @override
  State<SessionRecoveryScreen> createState() => _SessionRecoveryScreenState();
}

class _SessionRecoveryScreenState extends State<SessionRecoveryScreen>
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
    if (state == AppLifecycleState.resumed) {
      context.read<AuthViewModel>().restore();
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Scaffold(
      backgroundColor: colors.background,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Column(
                mainAxisSize: MainAxisSize.min,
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
                  const AuthHeader(
                    title: "Couldn't verify your session",
                    lead:
                        'Your sign-in is saved. Check your connection and try '
                        'again.',
                  ),
                  const SizedBox(height: 28),
                  CanopyButton(
                    key: const ValueKey('session-retry'),
                    label: 'Retry',
                    expand: true,
                    onPressed: () => context.read<AuthViewModel>().restore(),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
