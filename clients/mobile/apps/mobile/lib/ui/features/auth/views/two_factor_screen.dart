import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:provider/provider.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/auth_header.dart';

/// Collects a second factor for an [AuthStatus.twoFactorPending] sign-in.
///
/// The single field accepts either a 6-digit authenticator (TOTP) code or a
/// backup code — the server decides which. Submitting drives
/// [AuthViewModel.verifyTwoFactor]; the root auth gate swaps this screen out on
/// success. Cancelling calls [AuthViewModel.cancelTwoFactor] and returns to the
/// sign-in screen.
class TwoFactorScreen extends StatefulWidget {
  const TwoFactorScreen({super.key});

  @override
  State<TwoFactorScreen> createState() => _TwoFactorScreenState();
}

class _TwoFactorScreenState extends State<TwoFactorScreen> {
  final _codeController = TextEditingController();
  bool _submitting = false;

  @override
  void dispose() {
    _codeController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final code = _codeController.text.trim();
    if (code.isEmpty) return;
    // Capture the view model before the await so we never touch BuildContext
    // across the async gap.
    final viewModel = context.read<AuthViewModel>();
    setState(() => _submitting = true);
    await viewModel.verifyTwoFactor(code);
    if (!mounted) return;
    setState(() => _submitting = false);
  }

  void _cancel() {
    context.read<AuthViewModel>().cancelTwoFactor();
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final errorMessage = context.select<AuthViewModel, String?>(
      (vm) => vm.errorMessage,
    );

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
                  const AuthHeader(
                    title: 'Two-factor authentication',
                    lead:
                        'Enter the 6-digit code from your authenticator app, '
                        'or one of your backup codes.',
                  ),
                  const SizedBox(height: 28),
                  if (errorMessage != null) ...[
                    AuthError(errorMessage),
                    const SizedBox(height: 16),
                  ],
                  TextField(
                    controller: _codeController,
                    enabled: !_submitting,
                    autofocus: true,
                    autocorrect: false,
                    enableSuggestions: false,
                    textInputAction: TextInputAction.done,
                    onSubmitted: _submitting
                        ? null
                        : (_) => unawaited(_submit()),
                    decoration: const InputDecoration(
                      labelText: 'Authentication code',
                      border: OutlineInputBorder(),
                      prefixIcon: Icon(Icons.lock_outline),
                    ),
                  ),
                  const SizedBox(height: 24),
                  CanopyButton(
                    label: 'Verify',
                    expand: true,
                    loading: _submitting,
                    onPressed: () => unawaited(_submit()),
                  ),
                  const SizedBox(height: 4),
                  CanopyButton(
                    label: 'Cancel',
                    expand: true,
                    variant: CanopyButtonVariant.inline,
                    foregroundColor: colors.foreground,
                    onPressed: _submitting ? null : _cancel,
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
