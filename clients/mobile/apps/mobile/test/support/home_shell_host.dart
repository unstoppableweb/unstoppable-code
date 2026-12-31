import 'package:flutter/material.dart';
import 'package:mobile/app/computer_connect_scope.dart';
import 'package:mobile/app/computer_connect_transport.dart';
import 'package:mobile/app/push_tap_binding.dart';
import 'package:mobile/app/rust_computer_connect.dart';
import 'package:mobile/data/repositories/auth_repository.dart';
import 'package:mobile/services/push_message_coordinator.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/workspace_context_provider.dart';
import 'package:mobile/ui/features/device_link/computer_connect/usage_model.dart';
import 'package:mobile/ui/features/home/authenticated_shell.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:mobile/ui/features/home/views/home_shell.dart';
import 'package:provider/provider.dart';

import 'rust_test_computer.dart';

class HomeShellHost extends StatelessWidget {
  const HomeShellHost({
    super.key,
    required this.rust,
    this.mode = ThemeMode.light,
    this.textScale,
    this.coordinator,
  });

  final RustTestComputer rust;
  final ThemeMode mode;
  final double? textScale;
  final PushMessageCoordinator? coordinator;

  @override
  Widget build(BuildContext context) => MultiProvider(
    providers: [
      Provider<ComputerConnectTransport>.value(value: _Transport(rust)),
      ChangeNotifierProvider(
        create: (_) => AuthViewModel(repository: MockAuthRepository()),
      ),
      workspaceContextProvider(),
    ],
    child: HomeTabControllerProvider(
      tabs: homeTabsForShellMode(AuthenticatedShellMode.noOrganization),
      initialTab: HomeTab.chat,
      child: ComputerConnectScope(
        accountId: 'test-account',
        sessionToken: 'test-session',
        twoFactorProof: null,
        enabled: true,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light,
          darkTheme: AppTheme.dark,
          themeMode: mode,
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: switch (textScale) {
                final scale? => TextScaler.linear(scale),
                null => null,
              },
            ),
            child: child!,
          ),
          home: _taps(
            HomeShell(
              refreshActivity: (_) {},
              activityAccount: (_) => (
                isPersonalActive: true,
                organizationName: null,
                viewPersonal: null,
              ),
              membersTab: const SizedBox.shrink(),
              accountTab: const SizedBox.shrink(),
            ),
          ),
        ),
      ),
    ),
  );

  Widget _taps(Widget shell) => switch (coordinator) {
    final coordinator? => PushTapBinding(
      coordinator: coordinator,
      child: shell,
    ),
    null => shell,
  };
}

final class _Transport implements ComputerConnectTransport {
  _Transport(this.rust);

  final RustTestComputer rust;

  @override
  ComputerConnectBinding bind({
    required String origin,
    required String accountId,
    required String? Function() sessionToken,
    required String? Function() twoFactorProof,
  }) => (
    createAccount: () {
      rust.appOwnsAccount = true;
      return rust.account;
    },
    createUsage: (_) => _NoUsage(),
    orderRecents: rustRecentOrder,
    openLiveShare: (_, _) => throw UnimplementedError(),
  );

  @override
  Future<void> close() async {}
  @override
  Future<void> forgetStore() async {}
  @override
  Future<void> signOut(String? token) async {}
}

final class _NoUsage extends ChangeNotifier implements ComputerUsageModel {
  @override
  bool get isAvailable => false;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
