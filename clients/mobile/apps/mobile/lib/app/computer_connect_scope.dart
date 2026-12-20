import 'dart:async';

import 'package:mobile/ui/core/navigation/home_chat_destination.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_greetings.dart';
import 'package:mobile/ui/features/device_link/computer_connect/account_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/usage_model.dart';
import 'package:mobile/ui/core/provider_usage_source.dart';
import 'package:mobile/ui/core/widgets/computer_picker_builder.dart';
import 'package:mobile/ui/features/device_link/computer_connect/details_picker.dart';
import 'package:mobile/ui/features/device_link/computer_connect/screen.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_bot_strip.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/features/device_link/computer_connect/orchestrator/screen.dart';
import 'package:mobile/ui/features/device_link/computer_connect/computer_chat_row.dart';
import 'package:mobile/ui/features/device_link/computer_connect/recent_chats.dart';
import 'package:mobile/ui/core/navigation/home_computers.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/features/device_link/computer_connect/menu_computers.dart';
import 'package:mobile/ui/core/navigation/home_chat_open_request.dart';
import 'package:mobile/ui/features/device_link/computer_connect/push_chat_router.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';

import 'computer_connect_transport.dart';
import 'space_notifications_provider.dart';

/// Account-scoped composition for the Computer Connect Home.
/// The installation identity keeps old desktop pairings; credentials
/// and remembered computers are account/server scoped.
class ComputerConnectScope extends StatefulWidget {
  const ComputerConnectScope({
    super.key,
    required this.child,
    required this.accountId,
    required this.sessionToken,
    required this.twoFactorProof,
    required this.enabled,
    this.displayName,
    this.guest = true,
  });
  final Widget child;
  final String? accountId, sessionToken, twoFactorProof;
  final bool enabled;

  /// The account's display name and whether it is a guest, for voice
  /// greetings' first name.
  final String? displayName;
  final bool guest;
  @override
  State<ComputerConnectScope> createState() => _ComputerConnectScopeState();
}

class _ComputerConnectScopeState extends State<ComputerConnectScope>
    with WidgetsBindingObserver {
  ComputerAccountModel? _account;
  ComputerRecentChats? _recentChats;
  ComputerMenuComputers? _menuComputers;
  PushChatRouter? _pushChatRouter;
  ComputerUsageModel? _usage;

  /// Voice mode's background and lock-screen hold, one for the account's
  /// chats; a call in progress keeps the computer's session open.
  final _voiceCalls = MethodChannelVoiceCallPlatform();

  /// What voice greetings remember for this account, this app session.
  late final _voiceGreetings = VoiceGreetingMemory(
    firstName: () =>
        voiceGreetingFirstName(widget.displayName, guest: widget.guest),
  );
  AppLifecycleState? _lifecycle;
  bool get _enabled =>
      widget.enabled && widget.accountId != null && widget.sessionToken != null;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_enabled || _account != null) return;
    final binding = context.read<ComputerConnectTransport>().bind(
      origin: AppConfig.apiBaseUrl,
      accountId: widget.accountId!,
      sessionToken: () => widget.sessionToken,
      twoFactorProof: () => widget.twoFactorProof,
    );
    final account = binding.createAccount();
    _account = account;
    _usage = binding.createUsage(account);
    _recentChats = ComputerRecentChats(account, order: binding.orderRecents);
    _menuComputers = ComputerMenuComputers(account);
    _pushChatRouter = ComputerPushChatRouter(
      account: account,
      rows: _recentChats!.rows,
    );
    WidgetsBinding.instance.addObserver(this);
    _voiceCalls.callActive.addListener(_reportLifecycle);
    // The observer reports only later changes: an account created while the
    // app is not resumed starts in the app's state, so its restore does not
    // act as if the app were in the foreground.
    _reported = AppLifecycleState.resumed;
    _lifecycle = WidgetsBinding.instance.lifecycleState;
    _reportLifecycle();
    unawaited(account.restore());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _lifecycle = state;
    _reportLifecycle();
  }

  AppLifecycleState? _reported;

  /// The app's state as the account sees it: a voice mode call holds it in
  /// the foreground, as a phone call holds the line, until the call ends.
  void _reportLifecycle() {
    final actual = _lifecycle;
    if (actual == null) return;
    final state = _voiceCalls.callActive.value
        ? AppLifecycleState.resumed
        : actual;
    if (state == _reported) return;
    _reported = state;
    unawaited(_account?.lifecycleChanged(state));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _voiceCalls.callActive.removeListener(_reportLifecycle);
    _voiceCalls.dispose();
    _account?.dispose();
    _usage?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableProvider<ProviderUsageSource?>.value(
      value: _usage,
      child: _buildDestinations(context),
    );
  }

  /// The selected computer's custom Bots that have a Primary chat to open,
  /// while it is online to open them, led by its Orchestrator; none without
  /// a custom Bot.
  static List<HomeBotDestination> _botDestinations(
    ComputerAccountModel account,
    ComputerChatRows rows,
  ) {
    final id = account.sessions.selectedId;
    final controller = account.sessions.selected;
    if (id == null || controller == null || !controller.chats.online) {
      return const [];
    }
    final computerName = account.selectedName ?? '';
    final connection = controller.chats.connection;
    return homeBotStripBots(
      HomeBotDestination(
        name: orchestratorDisplayName(connection.orchestratorName),
        glyph: connection.orchestratorGlyph,
        chat: rows.orchestratorPrimary(id, computerName),
      ),
      [
        for (final bot in connection.customBots)
          if (rows.bot(id, computerName, bot) case final chat?)
            HomeBotDestination(name: bot.name, glyph: bot.glyph, chat: chat),
      ],
    );
  }

  Widget _buildDestinations(BuildContext context) {
    final account = _account;
    final recentChats = _recentChats;
    final menuComputers = _menuComputers;
    final pushChatRouter = _pushChatRouter;
    if (!_enabled ||
        account == null ||
        recentChats == null ||
        menuComputers == null ||
        pushChatRouter == null) {
      return widget.child;
    }
    return MultiProvider(
      providers: [
        // Read by account-wide bindings, such as the desktop app prompt.
        ListenableProvider<ComputerAccountModel>.value(value: account),
        Provider<ComputerPickerBuilder>.value(
          value: (title) =>
              ComputerDetailsPicker(account: account, title: title),
        ),
        ListenableProvider<HomeRecentChatsSource>.value(value: recentChats),
        // Read by the menu, which switches Home's computer.
        ListenableProvider<HomeComputersSource>.value(value: menuComputers),
        // Read by the notification-tap binding to open a chat on its computer.
        Provider<PushChatRouter>.value(value: pushChatRouter),
        // Read by voice mode in the computer's chat composers.
        Provider<VoiceCallPlatform>.value(value: _voiceCalls),
        Provider<VoiceGreetingMemory>.value(value: _voiceGreetings),
        // Read by worktree and Cowork rows for their notification choices.
        spaceNotificationsProvider(
          sessionToken: () => widget.sessionToken,
          twoFactorProof: () => widget.twoFactorProof,
        ),
      ],
      child: ListenableBuilder(
        listenable: account,
        child: widget.child,
        builder: (context, child) => HomeChatDestination(
          builder: (_) => ListenableBuilder(
            listenable: account,
            builder: (_, _) => ComputerHomeScreen(
              key: ObjectKey(account.sessions.selected),
              controller: account.sessions.selected,
              account: account,
              recentChats: recentChats,
            ),
          ),
          child: HomeOrchestratorDestination(
            builder: (_, isActive) => ComputerOrchestratorScreen(
              account: account,
              isActive: isActive,
            ),
            name: orchestratorDisplayName(
              account.sessions.selected?.chats.connection.orchestratorName,
            ),
            glyph:
                account.sessions.selected?.chats.connection.orchestratorGlyph,
            bots: _botDestinations(account, recentChats.rows),
            child: child!,
          ),
        ),
      ),
    );
  }
}
