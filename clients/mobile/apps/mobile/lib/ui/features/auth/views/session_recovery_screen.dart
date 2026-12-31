import 'package:flutter/material.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/session_failure.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/auth_header.dart';
import 'package:provider/provider.dart';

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
    final auth = context.read<AuthViewModel>();
    if (state == AppLifecycleState.resumed &&
        auth.recoveryStep == SessionRecoveryStep.signInAgain) {
      auth.restore();
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final failure = context.select<AuthViewModel, SessionFailure?>(
      (auth) => auth.sessionFailure,
    );
    final step = context.select<AuthViewModel, SessionRecoveryStep>(
      (auth) => auth.recoveryStep,
    );
    final confirmingReset = step == SessionRecoveryStep.confirmReset;
    final copy = switch (step) {
      SessionRecoveryStep.signInAgain => _copyFor(failure?.stage),
      SessionRecoveryStep.confirmReset => _confirmResetCopy,
      SessionRecoveryStep.resetFailed => _resetFailedCopy(
        Theme.of(context).platform,
      ),
    };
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
                  AuthHeader(title: copy.title, lead: copy.lead),
                  const SizedBox(height: 16),
                  Text(
                    copy.effect,
                    style: AppTypography.body.copyWith(
                      color: colors.foregroundSecondary,
                    ),
                  ),
                  const SizedBox(height: 28),
                  if (confirmingReset) ...[
                    CanopyButton(
                      key: const ValueKey('session-reset-storage'),
                      label: 'Reset sign-in and pairing',
                      expand: true,
                      onPressed: () =>
                          context.read<AuthViewModel>().resetSecureStorage(),
                    ),
                    const SizedBox(height: 8),
                    CanopyButton(
                      key: const ValueKey('session-cancel-reset'),
                      label: 'Cancel',
                      variant: CanopyButtonVariant.inline,
                      expand: true,
                      onPressed: () =>
                          context.read<AuthViewModel>().cancelStorageReset(),
                    ),
                  ] else
                    CanopyButton(
                      key: const ValueKey('session-sign-in-again'),
                      label: 'Sign in again',
                      expand: true,
                      onPressed: () =>
                          context.read<AuthViewModel>().signInAgain(),
                    ),
                  if (failure != null) ...[
                    const SizedBox(height: 20),
                    Text(
                      'Error code: ${failure.displayCode}',
                      key: const ValueKey('session-error-code'),
                      style: AppTypography.bodySmall.copyWith(
                        color: colors.foregroundSecondary,
                      ),
                    ),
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

typedef _RecoveryCopy = ({String title, String lead, String effect});

const _keptEffect =
    'Signing in again replaces only the sign-in saved on this phone. If that '
    "doesn't work, you'll be asked before anything else is removed.";

const _confirmResetCopy = (
  title: 'Reset sign-in and pairing on this phone?',
  lead:
      "This phone couldn't remove your saved sign-in. Resetting what "
      '${Brand.displayName} keeps in secure storage should fix that.',
  effect:
      "You'll need to sign in and pair your computers again. Chats saved on "
      'this phone are removed, but they stay on your computers. This can\'t '
      'be undone.',
);

_RecoveryCopy _resetFailedCopy(TargetPlatform platform) => (
  title: "Couldn't reset sign-in and pairing",
  lead:
      'Your old sign-in may still be saved on this phone, so '
      "${Brand.displayName} can't sign you in again yet.",
  effect: platform == TargetPlatform.iOS
      ? 'Restart your iPhone, unlock it and try again. Deleting '
            "${Brand.displayName} won't help, because iPhone keeps the saved "
            'sign-in.'
      : "Restart your phone and try again. If that doesn't help, open your "
            "phone's Settings, find ${Brand.displayName} under Apps, and clear "
            "its storage. You'll need to pair your computers again.",
);

_RecoveryCopy _copyFor(SessionFailureStage? stage) => switch (stage) {
  SessionFailureStage.storageRead => (
    title: "Couldn't read your saved sign-in",
    lead:
        "This phone couldn't open the sign-in it saved for "
        '${Brand.displayName}. Sign in again to save a new one.',
    effect: _keptEffect,
  ),
  SessionFailureStage.storageWrite => (
    title: "Couldn't save your sign-in",
    lead:
        "This phone couldn't save your sign-in to ${Brand.displayName}. Sign "
        'in again to retry.',
    effect: _keptEffect,
  ),
  SessionFailureStage.storageClear => (
    title: "Couldn't remove your saved sign-in",
    lead:
        "This phone couldn't delete the sign-in it saved for "
        '${Brand.displayName}, so it may open again with that account. Sign '
        'in again to retry.',
    effect: _keptEffect,
  ),
  SessionFailureStage.network => (
    title: "Couldn't reach ${Brand.displayName}",
    lead:
        "Your sign-in is still saved. Check this phone's internet connection "
        'and reopen the app, or sign in again.',
    effect: _keptEffect,
  ),
  SessionFailureStage.timeout => (
    title: "Couldn't check your sign-in in time",
    lead:
        '${Brand.displayName} took too long to answer, but your sign-in is '
        'still saved. Reopen the app to check it, or sign in again.',
    effect: _keptEffect,
  ),
  SessionFailureStage.httpStatus => (
    title: "Couldn't check your sign-in",
    lead:
        "${Brand.displayName}'s server returned an error, but your sign-in is "
        'still saved. Reopen the app to check it, or sign in again.',
    effect: _keptEffect,
  ),
  _ => (
    title: "Couldn't check your sign-in",
    lead:
        'Something went wrong during the check, but your sign-in is still '
        'saved. Reopen the app to check it, or sign in again.',
    effect: _keptEffect,
  ),
};
