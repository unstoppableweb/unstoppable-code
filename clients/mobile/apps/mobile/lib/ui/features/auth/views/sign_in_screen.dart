import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:provider/provider.dart';
import 'package:mobile/config/api_environment.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/config/demo_mode.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/sign_in_methods.dart';
import 'package:mobile/ui/features/auth/views/welcome_preview.dart';

class SignInScreen extends StatefulWidget {
  const SignInScreen({super.key});

  static const Duration environmentPickerHoldDuration = Duration(
    milliseconds: 700,
  );

  static const Duration maxReviewerTapDuration = Duration(milliseconds: 400);

  static const double logoTouchPadding = 16;

  static const double previewMinHeight = 700;

  static const double logoSize = 48;

  @override
  State<SignInScreen> createState() => _SignInScreenState();
}

class _SignInScreenState extends State<SignInScreen> {
  final TextEditingController _emailController = TextEditingController();
  final TextEditingController _passwordController = TextEditingController();
  int _logoTapCount = 0;
  bool _environmentPickerOpen = false;
  Timer? _quickTapWindow;
  bool _lastLogoPressWasQuick = false;

  @override
  void dispose() {
    _quickTapWindow?.cancel();
    _emailController.dispose();
    _passwordController.dispose();
    super.dispose();
  }

  void _signInWithSocial(SocialProvider provider) {
    unawaited(context.read<AuthViewModel>().signInWithSocial(provider));
  }

  void _signInWithApple() {
    unawaited(context.read<AuthViewModel>().signInWithApple());
  }

  void _handleLogoTap() {
    if (DemoMode.enabled.value) return;
    if (!_lastLogoPressWasQuick) {
      _logoTapCount = 0;
      return;
    }
    _advanceReviewerTapCount();
  }

  void _handleLogoSemanticTap() {
    if (DemoMode.enabled.value) return;
    _advanceReviewerTapCount();
  }

  void _advanceReviewerTapCount() {
    _logoTapCount++;
    if (_logoTapCount >= DemoMode.activationTapCount) {
      _logoTapCount = 0;
      DemoMode.enabled.value = true;
    }
  }

  void _handleLogoPointerDown(PointerDownEvent _) {
    _quickTapWindow?.cancel();
    _lastLogoPressWasQuick = true;
    _quickTapWindow = Timer(
      SignInScreen.maxReviewerTapDuration,
      () => _lastLogoPressWasQuick = false,
    );
  }

  void _handleLogoPointerUp(PointerUpEvent _) {
    _quickTapWindow?.cancel();
  }

  void _handleLogoPointerCancel(PointerCancelEvent _) {
    _quickTapWindow?.cancel();
    _lastLogoPressWasQuick = false;
  }

  void _handleLogoLongPress() {
    unawaited(_showEnvironmentPicker());
  }

  Future<void> _showEnvironmentPicker() async {
    if (_environmentPickerOpen || DemoMode.enabled.value) return;
    _environmentPickerOpen = true;
    final authViewModel = context.read<AuthViewModel>();
    try {
      final selected = await showDialog<ApiEnvironment>(
        context: context,
        builder: (dialogContext) => SimpleDialog(
          key: const Key('apiEnvironmentPicker'),
          title: const Text('Server environment'),
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(24, 0, 24, 12),
              child: Text(
                'Changing servers signs you out. Only predefined servers are available.',
              ),
            ),
            for (final environment in ApiEnvironment.values)
              if (AppConfig.isEnvironmentAvailable(environment))
                SimpleDialogOption(
                  key: Key('${environment.name}EnvironmentOption'),
                  onPressed: () => Navigator.of(dialogContext).pop(environment),
                  child: Row(
                    children: [
                      Icon(
                        AppConfig.environment == environment
                            ? Icons.radio_button_checked
                            : Icons.radio_button_unchecked,
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(environment.label),
                            Text(
                              environment == ApiEnvironment.production
                                  ? 'Live organization data'
                                  : 'Test organization data',
                              style: Theme.of(
                                dialogContext,
                              ).textTheme.bodySmall,
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
          ],
        ),
      );
      if (selected == null || selected == AppConfig.environment) return;

      if (!await authViewModel.signOut() || !mounted) return;
      await AppConfig.selectEnvironment(selected);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Could not change server environment.')),
      );
    } finally {
      _environmentPickerOpen = false;
    }
  }

  void _closeReviewerLogin() {
    _logoTapCount = 0;
    _emailController.clear();
    _passwordController.clear();
    DemoMode.enabled.value = false;
  }

  void _submitReviewerLogin() {
    unawaited(
      context.read<AuthViewModel>().signIn(
        email: _emailController.text.trim(),
        password: _passwordController.text,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final viewModel = context.watch<AuthViewModel>();
    final colors = AppColors.of(context);
    return ValueListenableBuilder<ApiEnvironment>(
      valueListenable: AppConfig.environmentListenable,
      builder: (context, _, _) => ValueListenableBuilder<bool>(
        valueListenable: DemoMode.enabled,
        builder: (context, reviewerLogin, _) => Scaffold(
          backgroundColor: colors.background,
          body: SafeArea(
            child: reviewerLogin
                ? Center(
                    child: SingleChildScrollView(
                      padding: const EdgeInsets.all(24),
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 400),
                        child: _buildReviewerLogin(context, viewModel),
                      ),
                    ),
                  )
                : LayoutBuilder(
                    builder: (context, viewport) => Center(
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 488),
                        child: CustomScrollView(
                          slivers: [
                            SliverPadding(
                              padding: const EdgeInsets.fromLTRB(24, 0, 24, 16),
                              sliver: SliverFillRemaining(
                                hasScrollBody: false,
                                child: _buildOAuth(
                                  context,
                                  viewModel,
                                  showPreview:
                                      viewport.maxHeight >=
                                      SignInScreen.previewMinHeight,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
          ),
        ),
      ),
    );
  }

  Widget _buildLogo(BuildContext context, {required bool isBusy}) {
    final theme = Theme.of(context);
    return Semantics(
      key: const Key('signInLogo'),
      button: true,
      enabled: !isBusy,
      label: 'Sign-in logo',
      excludeSemantics: true,
      onTap: isBusy ? null : _handleLogoSemanticTap,
      child: Listener(
        onPointerDown: _handleLogoPointerDown,
        onPointerUp: _handleLogoPointerUp,
        onPointerCancel: _handleLogoPointerCancel,
        child: RawGestureDetector(
          behavior: HitTestBehavior.opaque,
          excludeFromSemantics: true,
          gestures: <Type, GestureRecognizerFactory>{
            TapGestureRecognizer:
                GestureRecognizerFactoryWithHandlers<TapGestureRecognizer>(
                  TapGestureRecognizer.new,
                  (TapGestureRecognizer instance) {
                    instance.onTap = isBusy ? null : _handleLogoTap;
                  },
                ),
            LongPressGestureRecognizer:
                GestureRecognizerFactoryWithHandlers<
                  LongPressGestureRecognizer
                >(
                  () => LongPressGestureRecognizer(
                    duration: SignInScreen.environmentPickerHoldDuration,
                  ),
                  (LongPressGestureRecognizer instance) {
                    instance.onLongPress = isBusy ? null : _handleLogoLongPress;
                  },
                ),
          },
          child: Padding(
            padding: const EdgeInsets.all(SignInScreen.logoTouchPadding),
            child: Image.asset(
              'assets/splash/splash_logo.png',
              width: SignInScreen.logoSize,
              height: SignInScreen.logoSize,
              errorBuilder: (context, error, stackTrace) => Icon(
                Icons.hexagon_outlined,
                size: SignInScreen.logoSize,
                color: theme.colorScheme.primary,
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildOAuth(
    BuildContext context,
    AuthViewModel viewModel, {
    required bool showPreview,
  }) {
    final colors = AppColors.of(context);
    final isBusy = viewModel.status == AuthStatus.authenticating;
    final errorMessage = viewModel.errorMessage;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Transform.translate(
              offset: const Offset(-SignInScreen.logoTouchPadding, 0),
              child: _buildLogo(context, isBusy: isBusy),
            ),
            if (AppConfig.isStaging)
              Container(
                key: const Key('stagingEnvironmentBadge'),
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: colors['bg-attention-muted'],
                  borderRadius: BorderRadius.circular(AppRadii.full),
                ),
                child: Text(
                  'STAGING SERVER',
                  style: AppTypography.overline.copyWith(
                    color: colors['fg-attention'],
                  ),
                ),
              ),
          ],
        ),
        const SizedBox(height: 8),
        Semantics(
          header: true,
          child: Text(
            'Your agents, wherever you are.',
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        const SizedBox(height: 10),
        Text(
          'Answer questions, check progress and start new work on your '
          'computer, from your phone.',
          style: AppTypography.bodyLarge.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
        if (showPreview) ...[
          const SizedBox(height: 24),
          const WelcomePreview(),
        ],
        const Spacer(),
        const SizedBox(height: 20),
        Text(
          viewModel.signInOptions.signUpClosed
              ? 'Sign in'
              : 'Sign in or create an account',
          style: AppTypography.sectionLabel.copyWith(
            color: colors.foregroundSecondary,
          ),
          textAlign: TextAlign.center,
        ),
        if (errorMessage != null) ...[
          const SizedBox(height: 12),
          Semantics(
            liveRegion: true,
            child: Text(
              errorMessage,
              style: AppTypography.bodySmall.copyWith(
                color: colors['fg-destructive'],
              ),
              textAlign: TextAlign.center,
            ),
          ),
        ],
        SignInMethods(
          enabled: !isBusy,
          onSocial: _signInWithSocial,
          onApple: _signInWithApple,
        ),
        if (isBusy) ...[
          const SizedBox(height: 16),
          const Center(child: LoadingSpinner(size: 20)),
        ],
      ],
    );
  }

  Widget _buildReviewerLogin(BuildContext context, AuthViewModel viewModel) {
    final theme = Theme.of(context);
    final isBusy = viewModel.status == AuthStatus.authenticating;
    final errorMessage = viewModel.errorMessage;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Align(
          alignment: Alignment.centerLeft,
          child: IconButton(
            key: const Key('reviewerBackButton'),
            icon: const Icon(Icons.arrow_back),
            onPressed: isBusy ? null : _closeReviewerLogin,
            tooltip: 'Back',
          ),
        ),
        const SizedBox(height: 8),
        Text(
          'Sign in with email',
          style: theme.textTheme.headlineSmall?.copyWith(
            fontWeight: AppTypography.emphasisWeight,
            fontVariations: AppTypography.emphasisVariations,
          ),
          textAlign: TextAlign.center,
        ),
        const SizedBox(height: 32),
        if (errorMessage != null) ...[
          Text(
            errorMessage,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.error,
            ),
            textAlign: TextAlign.center,
          ),
          const SizedBox(height: 16),
        ],
        TextField(
          key: const Key('reviewerEmailField'),
          controller: _emailController,
          enabled: !isBusy,
          keyboardType: TextInputType.emailAddress,
          autocorrect: false,
          textInputAction: TextInputAction.next,
          decoration: const InputDecoration(
            labelText: 'Email',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          key: const Key('reviewerPasswordField'),
          controller: _passwordController,
          enabled: !isBusy,
          obscureText: true,
          textInputAction: TextInputAction.done,
          onSubmitted: (_) => isBusy ? null : _submitReviewerLogin(),
          decoration: const InputDecoration(
            labelText: 'Password',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 24),
        FilledButton(
          key: const Key('reviewerSignInButton'),
          onPressed: isBusy ? null : _submitReviewerLogin,
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)),
          child: const Text('Sign in'),
        ),
        if (isBusy) ...[
          const SizedBox(height: 24),
          const Center(
            child: SizedBox(
              width: 20,
              height: 20,
              child: CircularProgressIndicator(strokeWidth: 2),
            ),
          ),
        ],
      ],
    );
  }
}
