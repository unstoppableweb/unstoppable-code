import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/auth_header.dart';
import 'package:mobile/ui/features/auth/views/sign_in_methods.dart';
import 'package:provider/provider.dart';

class GuestSignInScreen extends StatefulWidget {
  const GuestSignInScreen({super.key});

  static Future<void> open(BuildContext context) {
    context.read<AuthViewModel>().clearError();
    return Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const GuestSignInScreen()));
  }

  @override
  State<GuestSignInScreen> createState() => _GuestSignInScreenState();
}

class _GuestSignInScreenState extends State<GuestSignInScreen> {
  late final AuthViewModel _auth = context.read<AuthViewModel>();
  bool _left = false;

  @override
  void initState() {
    super.initState();
    _auth.addListener(_leaveOnceSignedIn);
  }

  @override
  void dispose() {
    _auth.removeListener(_leaveOnceSignedIn);
    super.dispose();
  }

  void _leaveOnceSignedIn() {
    if (_left || !mounted) return;
    if (_auth.status == AuthStatus.authenticated && _auth.isGuest) return;
    final route = ModalRoute.of(context);
    if (route == null) return;
    _left = true;
    Navigator.of(context).removeRoute(route);
  }

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthViewModel>();
    final colors = AppColors.of(context);
    final busy = auth.isSigningIn;
    final errorMessage = auth.errorMessage;
    return Scaffold(
      backgroundColor: colors.background,
      appBar: AppBar(backgroundColor: colors.background),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(24, 8, 24, 24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const AuthHeader(
                    title: 'Sign in to keep your chats',
                    lead: 'Your guest chats come with you.',
                  ),
                  const SizedBox(height: 20),
                  if (errorMessage != null)
                    AuthError(errorMessage, key: const Key('guestSignInError')),
                  SignInMethods(
                    enabled: !busy,
                    onSocial: (provider) =>
                        unawaited(auth.signInWithSocial(provider)),
                    onApple: () => unawaited(auth.signInWithApple()),
                  ),
                  if (busy) ...[
                    const SizedBox(height: 16),
                    const Center(child: LoadingSpinner(size: 20)),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
