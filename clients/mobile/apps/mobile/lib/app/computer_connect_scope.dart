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
import 'package:mobile/ui/core/navigation/push_decision_resolver.dart';
import 'package:mobile/ui/features/device_link/computer_connect/push_chat_router.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';

import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/features/decisions/decisions_screen.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';

import 'computer_connect_transport.dart';
import 'computer_decisions.dart';
import 'space_notifications_provider.dart';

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
  ComputerDecisions? _decisions;

  final _voiceCalls = MethodChannelVoiceCallPlatform();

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
    _decisions = ComputerDecisions(account: account, rows: _recentChats!.rows);
    WidgetsBinding.instance.addObserver(this);
    _voiceCalls.callActive.addListener(_reportLifecycle);
    _reported = AppLifecycleState.resumed;
    _lifecycle = WidgetsBinding.instance.lifecycleState;
    _reportLifecycle();
    unawaited(account.restore());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _lifecycle = state;
    _decisions?.setForeground(switch (state) {
      AppLifecycleState.resumed || AppLifecycleState.inactive => true,
      _ => false,
    });
    _reportLifecycle();
  }

  AppLifecycleState? _reported;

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
    _decisions?.dispose();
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

  void _openDecisions() =>
      context.read<HomeTabController>().select(HomeTab.decisions);

  Widget _decisionsScreen(BuildContext context, bool active) {
    final decisions = _decisions;
    final inbox = decisions?.selected;
    return decisions == null || inbox == null
        ? const DecisionsWithoutComputer()
        : DecisionsScreen(
            key: ObjectKey(inbox),
            inbox: inbox,
            active: active,
            onOpen: decisions.open,
          );
  }

  Widget _buildDestinations(BuildContext context) {
    final account = _account;
    final recentChats = _recentChats;
    final menuComputers = _menuComputers;
    final pushChatRouter = _pushChatRouter;
    final decisions = _decisions;
    if (!_enabled ||
        account == null ||
        recentChats == null ||
        menuComputers == null ||
        pushChatRouter == null ||
        decisions == null) {
      return widget.child;
    }
    return MultiProvider(
      providers: [
        ListenableProvider<ComputerAccountModel>.value(value: account),
        Provider<ComputerPickerBuilder>.value(
          value: (title) =>
              ComputerDetailsPicker(account: account, title: title),
        ),
        ListenableProvider<HomeRecentChatsSource>.value(value: recentChats),
        ListenableProvider<HomeComputersSource>.value(value: menuComputers),
        Provider<PushChatRouter>.value(value: pushChatRouter),
        Provider<PushDecisionResolver>.value(value: decisions.resolveDecision),
        Provider<VoiceCallPlatform>.value(value: _voiceCalls),
        Provider<VoiceGreetingMemory>.value(value: _voiceGreetings),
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
            child: ListenableBuilder(
              listenable: decisions,
              child: child,
              builder: (_, child) => HomeDecisionsDestination(
                builder: _decisionsScreen,
                available: decisions.selected?.available ?? false,
                waitingCount: decisions.selected?.waitingCount ?? 0,
                waiting: decisions.waiting,
                open: decisions.open,
                openAll: _openDecisions,
                child: child!,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
