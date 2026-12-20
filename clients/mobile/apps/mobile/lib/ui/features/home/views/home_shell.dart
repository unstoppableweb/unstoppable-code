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
import 'package:mobile/ui/features/feed/views/feed_screen.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:mobile/ui/features/home/views/organization_context_gate.dart';
import 'package:mobile/ui/features/home/views/widgets/home_navigation_drawer.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/features/home/views/widgets/workspace_context_switcher.dart';
import 'package:mobile/ui/features/members/views/members_screen.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/features/stats/views/stats_screen.dart';

/// How far the visible content card gets pushed off-screen never exceeds this
/// menu width, so tablets keep a reachable card edge.
const double _maxMenuWidth = 360;

/// Horizontal gutter the content card keeps on-screen while the menu is open.
const double _cardPeek = 64;

/// Width of the topmost strip that gives edge-originating drawer gestures
/// priority over horizontal content such as the Usage tab pager.
const double _edgeDragZoneWidth = 24;

/// Corner radius of the content card when the menu is fully open.
const double _openCardRadius = 28;

/// Drag speeds past this many pixels per second fling the menu in the drag
/// direction instead of settling to the nearest endpoint.
const double _flingVelocity = 365;

/// Authenticated shell with a stable detail navigator and adaptive navigation.
/// Wide windows show a chat sidebar; UIKit vertical-bar windows use a side
/// rail in both sizes. Other compact windows retain slide-behind navigation.
/// Each destination keeps its state via [IndexedStack].
///
/// The visible set is not fixed. A user with no organization gets a shorter
/// menu (see [noOrganizationHomeTabs]), so the shell renders whatever
/// [HomeTabController.tabs] lists rather than a hard-coded five.
class HomeShell extends StatefulWidget {
  const HomeShell({
    super.key,
    required this.refreshActivity,
    required this.activityAccount,
    this.membersTab = const MembersScreen(),
    this.accountTab = const AccountScreen(),
  });

  /// Reloads Activity from the given context (see [ActivityRefreshBinding]).
  final void Function(BuildContext context) refreshActivity;

  /// Reads the account facts Activity shows from the given context. Activity
  /// calls it while it builds, so a watch there rebuilds Activity when they
  /// change.
  final ActivityAccount Function(BuildContext context) activityAccount;

  /// Content for [HomeTab.members].
  ///
  /// Defaults to the real [MembersScreen], which requires an org-scoped
  /// `MembersViewModel`. The no-organization shell swaps in a substitute that
  /// needs no such provider, which is what keeps that shell from reaching for
  /// org-scoped data it cannot have.
  final Widget membersTab;

  /// Content for [HomeTab.account] (Settings).
  ///
  /// Defaults to the real [AccountScreen], which reads the account-security
  /// view models. The guest shell (CAN-2872) swaps in a guest Settings page,
  /// because a guest has no sign-in methods, two-factor or API keys to show.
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
    // The selected chat's chrome replaces detail immediately. Its connection
    // binds after the outgoing screen unmounts, without revealing other tabs.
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

  /// Chats a notification tap resolved; a cold start can request one before
  /// this shell mounts, so the first frame takes it too.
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
      // The wide layout's chat list shows Recents.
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

  /// A computer row shows Home with that computer, switched in place.
  void _showComputer(String id) {
    unawaited(context.read<HomeComputersSource?>()?.select(id));
    _openNewChat();
  }

  /// The drawer's Chat button shows the Chat destination; Home keeps its
  /// unsent draft.
  void _openNewChat() {
    // Selecting always notifies, which closes the menu.
    _tabController?.select(HomeTab.chat);
    _adaptiveKey.currentState?.showDetail();
  }

  /// Replace the main pane from the tap; route and connection cleanup must
  /// not hold the selected chat's visible destination behind the drawer.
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
    // The Orchestrator needs Computer connect; without it the row is hidden.
    final hasOrchestrator =
        HomeOrchestratorDestination.maybeOf(context) != null;
    final rowTabs = [
      for (final tab in tabs)
        if (tab != HomeTab.advisor || hasOrchestrator) tab,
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
                // A screen opened above the tab's content.
                if (canPop) _openRequests?.noteNavigation();
                setState(() => _detailCanPop = canPop);
              }
            },
            child: IndexedStack(
              index: showsRecent ? tabs.length : tabController.selectedIndex,
              children: [
                for (final tab in tabs) _contentFor(tab),
                if (_recentChat.page case final page?)
                  KeyedSubtree(key: ObjectKey(page), child: page),
              ],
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
                    // Keep one recognizer above the changing menu/card subtree so
                    // revealing the drawer cannot dispose an in-flight drag.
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
                              // Gentle parallax: the menu drifts in from the left as
                              // the card slides away, landing flush at the edge.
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
                                      // Computers lead to Home; without
                                      // them the Chat button does.
                                      onNewChat:
                                          computers == null &&
                                              tabs.contains(HomeTab.chat)
                                          ? _openNewChat
                                          : null,
                                      // Selecting always notifies, which
                                      // closes the menu.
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
                                // Foreground so the hairline and the open-menu
                                // tint paint over the card's own content right at
                                // the clipped edge. The tint lives HERE, as a
                                // rounded fill, rather than as a full-rect child
                                // inside the clip: Impeller does not apply a
                                // rounded ClipRRect to content painted after a
                                // BackdropFilter (the app bar) unless the whole
                                // card goes through a save layer, which used to
                                // cost a full offscreen composite on every frame
                                // of the slide.
                                position: DecorationPosition.foreground,
                                decoration: BoxDecoration(
                                  borderRadius: BorderRadius.circular(
                                    _openCardRadius * t,
                                  ),
                                  // Lift the card slightly in dark mode and dim it
                                  // slightly in light mode.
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
                                  // A plain clip layer: no offscreen save layer for
                                  // the whole card on every frame of the slide.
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
                                          // The card is translated every frame of
                                          // the slide; its own layer lets the
                                          // raster cache reuse the tab content
                                          // (and its blurred app bar) instead of
                                          // redrawing it per frame.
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
                                      // While the menu is open the card is inert:
                                      // this scrim swallows every pointer and
                                      // tapping or dragging it closes the menu. It
                                      // paints nothing; the tint is the card's
                                      // rounded foreground decoration above.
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
                          // Stay above horizontal descendants in the gesture arena
                          // so the established edge swipe works over pagers. The
                          // enclosing recognizer remains mounted across rebuilds
                          // and handles drags that begin outside this edge zone.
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

  /// Built once, so the menu-slide and theme rebuilds of the shell do not
  /// rebuild Activity. Its account and refresh forward to the current
  /// [HomeShell.activityAccount] and [HomeShell.refreshActivity].
  late final Widget _activityScreen = _ActivityScreen(
    account: _activityAccount,
    refresh: _refreshActivity,
  );

  ActivityAccount _activityAccount(BuildContext context) =>
      widget.activityAccount(context);

  void _refreshActivity(BuildContext context) =>
      widget.refreshActivity(context);

  /// Account for the [settingsHomeTabs], which are opened from it (CAN-3558);
  /// null for top-level destinations and shells without Account.
  HomeTab? _parentTabOf(HomeTab tab) =>
      settingsHomeTabs.contains(tab) &&
          (_tabController?.tabs.contains(HomeTab.account) ?? false)
      ? HomeTab.account
      : null;

  /// Home's composer face opens the Orchestrator, which has no menu row. A
  /// tear-off, as [_backToAccount] is.
  void _openOrchestrator() => _selectRailTab(HomeTab.advisor);

  /// Back from the Orchestrator returns to Home, where its face opened it.
  HomeTab? _backTargetOf(HomeTab tab) =>
      tab == HomeTab.advisor &&
          (_tabController?.tabs.contains(HomeTab.chat) ?? false)
      ? HomeTab.chat
      : null;

  /// A tear-off, not a closure, so the scope stays equal across the rebuilds
  /// of every menu-slide frame and does not notify its dependents.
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
    HomeTab.members => OrganizationContextGate(
      title: 'Members',
      child: widget.membersTab,
    ),
    // Without Computer connect the Orchestrator has no row to open it.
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

/// The account facts Activity shows (CAN-3715): whether Personal is the
/// active context, the selected team's name for the sharing notice, and the
/// action that selects Personal, null when the account has no Personal
/// organization.
typedef ActivityAccount = ({
  bool isPersonalActive,
  String? organizationName,
  VoidCallback? viewPersonal,
});

/// Activity as the shell composes it (CAN-3715): reloaded when the user comes
/// back to it, with the account facts its sharing notice needs. The shell owns
/// tab navigation and account switching, so the feed imports neither.
///
/// Personal shows the Personal organization's feed. Without a Personal
/// organization, Personal asks for an organization (CAN-4429), like Statistics and
/// Members.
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

/// Reads the menu's computers from the app-composed [HomeComputersSource],
/// rebuilding only the menu when they change; null without one.
class _MenuComputersBuilder extends StatelessWidget {
  const _MenuComputersBuilder({required this.builder});

  final Widget Function(BuildContext context, List<HomeComputer>? computers)
  builder;

  @override
  Widget build(BuildContext context) =>
      builder(context, context.watch<HomeComputersSource?>()?.computers);
}
