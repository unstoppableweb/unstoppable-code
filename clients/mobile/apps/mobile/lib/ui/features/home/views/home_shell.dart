import 'widgets/home_adaptive_layout.dart';
import 'widgets/home_chat_sidebar.dart';
import 'widgets/home_navigation_rail.dart';
import 'package:mobile/ui/core/navigation/home_chat_open_request.dart';
import 'package:mobile/ui/core/navigation/home_detail_pane.dart';
import 'dart:async';
import 'package:mobile/ui/core/navigation/home_chat_destination.dart';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/navigation/home_back_handlers.dart';
import 'package:provider/provider.dart';
import 'package:mobile/ui/features/account/views/account_screen.dart';
import 'package:mobile/ui/core/navigation/home_recent_chat_controller.dart';
import 'package:mobile/ui/core/navigation/home_computers.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/features/home/views/activity_refresh_binding.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/features/feed/views/feed_screen.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:mobile/ui/features/home/views/organization_context_gate.dart';
import 'package:mobile/ui/features/home/views/widgets/home_navigation_drawer.dart';
import 'package:mobile/ui/features/home/views/widgets/home_tab_stack.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/features/home/views/widgets/workspace_context_switcher.dart';
import 'package:mobile/ui/features/members/views/members_screen.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/features/stats/views/stats_screen.dart';

const double _maxMenuWidth = 360;

const double _cardPeek = 64;

const double _edgeDragZoneWidth = 24;

const double _openCardRadius = 28;

const double _flingVelocity = 365;

class HomeShell extends StatefulWidget {
  const HomeShell({
    super.key,
    required this.refreshActivity,
    required this.activityAccount,
    this.membersTab = const MembersScreen(),
    this.accountTab = const AccountScreen(),
  });

  final void Function(BuildContext context) refreshActivity;

  final ActivityAccount Function(BuildContext context) activityAccount;

  final Widget membersTab;

  final Widget accountTab;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell>
    with SingleTickerProviderStateMixin {
  late final AnimationController _menu;
  HomeTabController? _tabController;

  final _backHandlers = HomeBackHandlers();
  final _detailKey = GlobalKey<HomeDetailPaneState>();
  final _adaptiveKey = GlobalKey<HomeAdaptiveLayoutState>();
  final _sidebarKey = GlobalKey<HomeChatSidebarState>();
  bool _detailCanPop = false;
  late final _recentChat = HomeRecentChatController()
    ..addListener(_recentChatChanged);

  void _recentChatChanged() {
    if (_recentChat.page != null) {
      _openRequests?.noteNavigation();
      _adaptiveKey.currentState?.showDetail();
      _closeMenu();
    }
    setState(() {});
  }

  HomeTab? get _visibleTab =>
      _recentChat.page != null ? null : _tabController?.value;

  @override
  void initState() {
    super.initState();
    _menu = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 300),
      reverseDuration: const Duration(milliseconds: 250),
    );
  }

  HomeChatOpenRequests? _openRequests;

  void _takeOpenRequest() {
    if (!mounted) return;
    final chat = _openRequests?.take();
    if (chat != null) unawaited(_openRecentChat(chat));
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final openRequests = context.read<HomeChatOpenRequests?>();
    if (!identical(openRequests, _openRequests)) {
      _openRequests?.removeListener(_takeOpenRequest);
      _openRequests = openRequests?..addListener(_takeOpenRequest);
      WidgetsBinding.instance.addPostFrameCallback((_) => _takeOpenRequest());
    }
    final tabController = context.read<HomeTabController>();
    if (identical(tabController, _tabController)) return;

    _tabController?.removeListener(_handleTabChanged);
    _tabController = tabController..addListener(_handleTabChanged);
  }

  @override
  void dispose() {
    _openRequests?.removeListener(_takeOpenRequest);
    _recentChat.removeListener(_recentChatChanged);
    _recentChat.dispose();
    _tabController?.removeListener(_handleTabChanged);
    _menu.dispose();
    super.dispose();
  }

  void _handleTabChanged() {
    _adaptiveKey.currentState?.showDetail();
    _recentChat.close();
    _detailKey.currentState?.reset();
    if (!_menu.isDismissed) _closeMenu();
  }

  void _openMenu() {
    if (_adaptiveKey.currentState?.isAdaptive ?? false) {
      _refreshRecents();
      _adaptiveKey.currentState?.toggleChats();
      return;
    }
    _menu.fling(velocity: 1);
  }

  void _refreshRecents() {
    final source = context.read<HomeRecentChatsSource?>();
    if (source != null) unawaited(source.refresh());
  }

  void _closeMenu() {
    _menu.fling(velocity: -1);
  }

  void _showComputer(String id) {
    unawaited(context.read<HomeComputersSource?>()?.select(id));
    _openNewChat();
  }

  void _openNewChat() {
    _tabController?.select(HomeTab.chat);
    _adaptiveKey.currentState?.showDetail();
  }

  Future<void> _openRecentChat(HomeRecentChat chat) async {
    if (_recentChat.page != null &&
        !_recentChat.preparing &&
        chat.isCurrent()) {
      _adaptiveKey.currentState?.showDetail();
      _closeMenu();
      unawaited(_detailKey.currentState?.reset());
      return;
    }
    unawaited(
      _recentChat.open(
        chat,
        context,
        prepare: () async {
          await _adaptiveKey.currentState?.prepareDetail(() async {
            await _detailKey.currentState?.reset();
          });
        },
      ),
    );
  }

  void _selectRailTab(HomeTab tab) {
    if (tab == HomeTab.chat) {
      if (_recentChat.page == null && _visibleTab != HomeTab.chat) {
        _tabController?.select(HomeTab.chat);
      }
      _refreshRecents();
      _adaptiveKey.currentState?.showChats();
    } else {
      _tabController?.select(tab);
      _adaptiveKey.currentState?.showDetail();
    }
  }

  void _searchChats() {
    _refreshRecents();
    _adaptiveKey.currentState?.showChats();
    _sidebarKey.currentState?.focusSearch();
  }

  void _handleSystemBack() {
    final layout = _adaptiveKey.currentState;
    final navigator = _detailKey.currentState?.navigator.currentState;
    if (layout?.compactListVisible ?? false) {
      layout?.showDetail();
    } else if (!(layout?.isAdaptive ?? false) && !_menu.isDismissed) {
      _closeMenu();
    } else if (_backHandlers.consume()) {
      return;
    } else if (navigator?.canPop() ?? false) {
      unawaited(navigator!.maybePop());
    } else if (_recentChat.page != null) {
      _recentChat.close();
    } else if (_tabController case final controller?) {
      final parent =
          _parentTabOf(controller.value) ?? _backTargetOf(controller.value);
      if (parent != null) controller.select(parent);
    }
  }

  void _dragMenu(DragUpdateDetails details, double menuWidth) {
    if (_menu.isDismissed && (details.primaryDelta ?? 0) > 0) {
      _refreshRecents();
    }
    _menu.value += (details.primaryDelta ?? 0) / menuWidth;
  }

  void _settleMenu(DragEndDetails details, double menuWidth) {
    final velocity = details.velocity.pixelsPerSecond.dx;
    if (velocity.abs() >= _flingVelocity) {
      _menu.fling(velocity: velocity / menuWidth);
    } else {
      _menu.fling(velocity: _menu.value >= 0.5 ? 1 : -1);
    }
  }

  @override
  Widget build(BuildContext context) {
    final tabController = context.watch<HomeTabController>();
    final tabs = tabController.tabs;
    final hasOrchestrator =
        HomeOrchestratorDestination.maybeOf(context) != null;
    final decisions = HomeDecisionsDestination.maybeOf(context);
    final decisionsWaiting = decisions?.waitingCount ?? 0;
    final rowTabs = [
      for (final tab in tabs)
        if (switch (tab) {
          HomeTab.advisor => hasOrchestrator,
          HomeTab.decisions => decisions?.available ?? false,
          _ => true,
        })
          tab,
    ];
    final showsRecent = _recentChat.page != null;
    final outlineColor = Theme.of(context).colorScheme.outlineVariant;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _handleSystemBack();
      },
      child: HomeNavigationScope(
        openDrawer: _openMenu,
        backHandlers: _backHandlers,
        openOrchestrator: hasOrchestrator ? _openOrchestrator : null,
        child: HomeAdaptiveLayout(
          key: _adaptiveKey,
          initiallyShowChats: _visibleTab == HomeTab.chat,
          sidebar: HomeChatSidebar(
            key: _sidebarKey,
            showsRecentChat: showsRecent,
            onOpenChat: _openRecentChat,
          ),
          railBuilder: (context, listVisible) => HomeNavigationRail(
            tabs: rowTabs,
            decisionsWaiting: decisionsWaiting,
            selectedTab: showsRecent ? HomeTab.chat : tabController.value,
            onSelected: _selectRailTab,
            listVisible: listVisible,
            onToggleList: _openMenu,
            onSearch: _searchChats,
            onNewChat: tabs.contains(HomeTab.chat) ? _openNewChat : null,
          ),
          child: HomeDetailPane(
            key: _detailKey,
            onCanPopChanged: (canPop) {
              if (_detailCanPop != canPop) {
                if (canPop) _openRequests?.noteNavigation();
                setState(() => _detailCanPop = canPop);
              }
            },
            child: HomeTabStack(
              tabs: tabs,
              selected: tabController.value,
              contentFor: _contentFor,
              recentChat: _recentChat.page,
            ),
          ),
          legacyBuilder: (detail) => Scaffold(
            backgroundColor: HomeNavigationDrawer.backgroundColorOf(context),
            body: LayoutBuilder(
              builder: (context, constraints) {
                final menuWidth = math.min(
                  _maxMenuWidth,
                  math.max(0, constraints.maxWidth - _cardPeek).toDouble(),
                );
                return AnimatedBuilder(
                  animation: _menu,
                  builder: (context, _) {
                    final t = _menu.value;
                    final menuVisible = t > 0;
                    return GestureDetector(
                      behavior: HitTestBehavior.translucent,
                      onHorizontalDragUpdate: _detailCanPop
                          ? null
                          : (details) => _dragMenu(details, menuWidth),
                      onHorizontalDragEnd: _detailCanPop
                          ? null
                          : (details) => _settleMenu(details, menuWidth),
                      child: Stack(
                        children: [
                          if (menuVisible)
                            Positioned(
                              key: const ValueKey(
                                'home-navigation-drawer-slot',
                              ),
                              left: 0,
                              top: 0,
                              bottom: 0,
                              width: menuWidth,
                              child: Transform.translate(
                                offset: Offset(-(1 - t) * menuWidth * 0.25, 0),
                                child: _MenuComputersBuilder(
                                  builder: (context, computers) {
                                    final onHome =
                                        !showsRecent &&
                                        tabController.value == HomeTab.chat;
                                    return HomeNavigationDrawer(
                                      contextRow: const WorkspaceContextRow(),
                                      tabs: rowTabs,
                                      decisionsWaiting: decisionsWaiting,
                                      selectedTab: showsRecent
                                          ? null
                                          : tabController.value,
                                      onSelected: (tab) {
                                        tabController.select(tab);
                                        _closeMenu();
                                      },
                                      computers: computers == null
                                          ? null
                                          : [
                                              for (final computer in computers)
                                                (
                                                  id: computer.id,
                                                  name: computer.name,
                                                  detail: computer.detail,
                                                  status: computer.status,
                                                  selected:
                                                      onHome &&
                                                      computer.selected,
                                                ),
                                            ],
                                      onSelectComputer: _showComputer,
                                      onConnectComputer:
                                          tabs.contains(HomeTab.chat)
                                          ? _openNewChat
                                          : null,
                                      onNewChat:
                                          computers == null &&
                                              tabs.contains(HomeTab.chat)
                                          ? _openNewChat
                                          : null,
                                      onOpenSettings:
                                          tabs.contains(HomeTab.account)
                                          ? () => tabController.select(
                                              HomeTab.account,
                                            )
                                          : null,
                                    );
                                  },
                                ),
                              ),
                            ),
                          Positioned.fill(
                            key: const ValueKey('home-content-slot'),
                            child: Transform.translate(
                              offset: Offset(menuWidth * t, 0),
                              child: DecoratedBox(
                                position: DecorationPosition.foreground,
                                decoration: BoxDecoration(
                                  borderRadius: BorderRadius.circular(
                                    _openCardRadius * t,
                                  ),
                                  color: !menuVisible
                                      ? null
                                      : Theme.of(context).brightness ==
                                            Brightness.dark
                                      ? Colors.white.withValues(alpha: 0.08 * t)
                                      : Colors.black.withValues(
                                          alpha: 0.15 * t,
                                        ),
                                  border: menuVisible
                                      ? Border.all(
                                          color: outlineColor.withValues(
                                            alpha: outlineColor.a * t,
                                          ),
                                        )
                                      : null,
                                ),
                                child: ClipRRect(
                                  clipBehavior: Clip.antiAlias,
                                  borderRadius: BorderRadius.circular(
                                    _openCardRadius * t,
                                  ),
                                  child: Stack(
                                    fit: StackFit.expand,
                                    children: [
                                      ExcludeSemantics(
                                        excluding: menuVisible,
                                        child: FocusScope(
                                          key: const ValueKey(
                                            'home-content-focus-scope',
                                          ),
                                          canRequestFocus: !menuVisible,
                                          child: RepaintBoundary(
                                            key: const ValueKey(
                                              'home-content-repaint-boundary',
                                            ),
                                            child: HomeNavigationScope(
                                              openDrawer: _openMenu,
                                              backHandlers: _backHandlers,
                                              contentVisible: !menuVisible,
                                              openOrchestrator: hasOrchestrator
                                                  ? _openOrchestrator
                                                  : null,
                                              child: detail,
                                            ),
                                          ),
                                        ),
                                      ),
                                      if (menuVisible)
                                        Semantics(
                                          button: true,
                                          label: 'Close navigation menu',
                                          child: GestureDetector(
                                            key: const ValueKey(
                                              'home-menu-scrim',
                                            ),
                                            behavior: HitTestBehavior.opaque,
                                            onTap: _closeMenu,
                                            child: const SizedBox.expand(),
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                          if (!_detailCanPop)
                            Positioned(
                              key: const ValueKey('home-edge-drag-zone'),
                              left: 0,
                              top: 0,
                              bottom: 0,
                              width: _edgeDragZoneWidth,
                              child: GestureDetector(
                                behavior: HitTestBehavior.translucent,
                                onHorizontalDragUpdate: (details) =>
                                    _dragMenu(details, menuWidth),
                                onHorizontalDragEnd: (details) =>
                                    _settleMenu(details, menuWidth),
                              ),
                            ),
                        ],
                      ),
                    );
                  },
                );
              },
            ),
          ),
        ),
      ),
    );
  }

  late final Widget _activityScreen = _ActivityScreen(
    account: _activityAccount,
    refresh: _refreshActivity,
  );

  ActivityAccount _activityAccount(BuildContext context) =>
      widget.activityAccount(context);

  void _refreshActivity(BuildContext context) =>
      widget.refreshActivity(context);

  HomeTab? _parentTabOf(HomeTab tab) =>
      settingsHomeTabs.contains(tab) &&
          (_tabController?.tabs.contains(HomeTab.account) ?? false)
      ? HomeTab.account
      : null;

  void _openOrchestrator() => _selectRailTab(HomeTab.advisor);

  HomeTab? _backTargetOf(HomeTab tab) =>
      (tab == HomeTab.advisor || tab == HomeTab.decisions) &&
          (_tabController?.tabs.contains(HomeTab.chat) ?? false)
      ? HomeTab.chat
      : null;

  void _backToAccount() => _tabController?.select(HomeTab.account);

  Widget _contentFor(HomeTab tab) => _parentTabOf(tab) == null
      ? _screenFor(tab)
      : HomeNavigationScope(
          openDrawer: _openMenu,
          goBack: _backToAccount,
          child: _screenFor(tab),
        );

  Widget _screenFor(HomeTab tab) => switch (tab) {
    HomeTab.activity => _activityScreen,
    HomeTab.usage => const OrganizationContextGate(
      title: 'Statistics',
      child: StatsScreen(),
    ),
    HomeTab.decisions =>
      HomeDecisionsDestination.maybeOf(
            context,
          )?.builder(context, _visibleTab == HomeTab.decisions) ??
          const SizedBox.shrink(),
    HomeTab.artifacts =>
      ArtifactsScope.maybeOf(
            context,
          )?.buildList(active: _visibleTab == HomeTab.artifacts) ??
          const SizedBox.shrink(),
    HomeTab.members => OrganizationContextGate(
      title: 'Members',
      child: widget.membersTab,
    ),
    HomeTab.advisor =>
      HomeOrchestratorDestination.maybeOf(
            context,
          )?.builder(context, _visibleTab == HomeTab.advisor) ??
          const SizedBox.shrink(),
    HomeTab.account => widget.accountTab,
    HomeTab.chat =>
      HomeChatDestination.maybeOf(context)?.builder(context) ??
          widget.accountTab,
  };
}

typedef ActivityAccount = ({
  bool isPersonalActive,
  String? organizationName,
  VoidCallback? viewPersonal,
});

class _ActivityScreen extends StatelessWidget {
  const _ActivityScreen({required this.account, required this.refresh});

  final ActivityAccount Function(BuildContext context) account;
  final void Function(BuildContext context) refresh;

  @override
  Widget build(BuildContext context) {
    final account = this.account(context);
    final activity = ActivityRefreshBinding(
      refresh: refresh,
      child: FeedScreen(
        organizationName: account.organizationName,
        onViewPersonal: account.viewPersonal,
      ),
    );
    if (account.isPersonalActive) return activity;
    return OrganizationContextGate(title: 'Timeline', child: activity);
  }
}

class _MenuComputersBuilder extends StatelessWidget {
  const _MenuComputersBuilder({required this.builder});

  final Widget Function(BuildContext context, List<HomeComputer>? computers)
  builder;

  @override
  Widget build(BuildContext context) =>
      builder(context, context.watch<HomeComputersSource?>()?.computers);
}
