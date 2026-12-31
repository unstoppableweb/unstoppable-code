import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_row.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_section.dart';
import 'package:mobile/data/models/auth_source.dart';
import 'package:mobile/ui/core/action_dialogs.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/features/account/view_models/auth_sources_view_model.dart';
import 'package:mobile/ui/features/account/view_models/two_factor_view_model.dart';
import 'package:provider/provider.dart';

class LoginMethodsScreen extends StatelessWidget {
  const LoginMethodsScreen({super.key});

  static void open(BuildContext context) {
    final sources = context.read<AuthSourcesViewModel>();
    final twoFactor = context.read<TwoFactorViewModel>();
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MultiProvider(
            providers: [
              ChangeNotifierProvider<AuthSourcesViewModel>.value(
                value: sources,
              ),
              ChangeNotifierProvider<TwoFactorViewModel>.value(
                value: twoFactor,
              ),
            ],
            child: const LoginMethodsScreen(),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final vm = context.watch<AuthSourcesViewModel>();
    return CanopyScaffold(
      appBar: CanopyAppBar(
        automaticallyImplyLeading: true,
        content: const Text('Login methods'),
      ),
      body: Builder(
        builder: (context) => ListView(
          padding:
              CanopyScaffold.contentPaddingOf(context) +
              const EdgeInsets.all(AppDimens.padding16),
          children: [
            CanopySettingsSection(
              children: [
                if (vm.isLoading)
                  const CanopySettingsRow(
                    title: 'Login methods',
                    value: CanopySettingsValue.loading(),
                  )
                else if (vm.error != null && vm.sources.isEmpty)
                  CanopySettingsRow(
                    title: 'Could not load login methods.',
                    trailing: CanopyButton(
                      label: 'Retry',
                      variant: CanopyButtonVariant.inline,
                      onPressed: () => unawaited(vm.load()),
                    ),
                  )
                else if (vm.sources.isEmpty)
                  const CanopySettingsRow(title: 'No login methods found.')
                else
                  for (final source in vm.sources)
                    _LoginMethodRow(source: source, vm: vm),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _LoginMethodRow extends StatelessWidget {
  const _LoginMethodRow({required this.source, required this.vm});

  final AuthSource source;
  final AuthSourcesViewModel vm;

  @override
  Widget build(BuildContext context) {
    final linked = formatRelativeTime(source.linkedAt);
    return CanopySettingsRow(
      title: source.label,
      subtitle: linked.isEmpty ? 'Connected' : 'Connected $linked',
      trailing: source.canUnlink
          ? CanopyIconButton.custom(
              iconBuilder: (tint, size) => ExcludeSemantics(
                child: CanopyIcon(
                  glyph: CanopyGlyph.crossMedium,
                  size: size,
                  tint: tint,
                ),
              ),
              tooltip: 'Unlink',
              onPressed: vm.isMutating ? null : () => _confirmUnlink(context),
            )
          : null,
    );
  }

  Future<void> _confirmUnlink(BuildContext context) async {
    final confirmed = await confirmDestructive(
      context,
      title: 'Unlink login method',
      message:
          'Unlink ${source.label}? You will no longer be able to sign in with it.',
      confirmLabel: 'Unlink',
    );
    if (!confirmed || vm.isDisposed || !context.mounted) return;
    final twoFactorVm = context.read<TwoFactorViewModel>();
    final unlinked = await vm.unlink(source);
    if (unlinked &&
        source.providerId == 'credential' &&
        !twoFactorVm.isDisposed) {
      unawaited(twoFactorVm.load());
    }
    if (unlinked || vm.isDisposed || !context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('Could not unlink the login method.')),
    );
  }
}
