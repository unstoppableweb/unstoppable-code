import 'package:mobile/ui/core/navigation/app_route_scope.dart';
import 'package:mobile/services/speech_recognizer.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_scope.dart';
import 'package:mobile/ui/core/chat/widgets/voice_composer_binding.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/core/navigation/home_back_handlers.dart';
import 'package:mobile/ui/core/activity/worktree_activity_context.dart';
import 'computer_connect/activity_drawer.dart';
import 'computer_connect/preview/preview_screen.dart';
import 'pipelines/chat_activity.dart';
import 'computer_connect/work_composer.dart';
import 'computer_connect/voice_call/voice_mode_binding.dart';
import 'dart:async';
import 'package:mobile/data/models/chat_message.dart' show AskUserQuestionState;
import 'package:mobile/ui/core/chat/view_models/composer_menu_controller.dart'
    show ComposerCommandSource;
import 'package:mobile/ui/core/chat/view_models/composer_plugins_controller.dart'
    show ComposerPluginsSource;
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'computer_connect/files_model.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/protocol.dart';
import 'package:mobile/ui/core/chat/widgets/chat_body.dart';
import 'package:mobile/ui/core/chat/widgets/chat_input.dart';
import 'package:mobile/ui/core/chat/widgets/chat_location_subtitle.dart';
import 'package:mobile/ui/core/chat/widgets/chat_provisioning.dart';
import 'package:mobile/ui/core/chat/widgets/chat_tabs_sheet.dart';
import 'package:mobile/ui/core/chat/widgets/pending_question_card.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:mobile/services/attachment_picker.dart';
import 'package:mobile/services/platform_attachment_picker.dart';
import 'package:mobile/ui/core/chat/view_models/chat_attachment_controller.dart';
import 'package:mobile/ui/core/chat/widgets/attachment_thumbnail_scope.dart';
import 'package:mobile/ui/core/chat/widgets/chat_attachment_input.dart';
import 'package:mobile/ui/core/chat/view_models/prompt_suggestion.dart';
import 'package:mobile/ui/core/widgets/transcript_file_links.dart';
import 'chats_view_model.dart';
import 'device_chat_satisfaction_host.dart';
import 'computer_connect/bot_conversations.dart';
import 'computer_connect/chat_controls.dart';
import 'computer_connect/computer_chat_visuals.dart';
import 'computer_connect/chat_feed_view.dart';
import 'computer_connect/file_browser_screen.dart';
import 'computer_connect/file_screen.dart';
import 'computer_connect/settings_notice.dart';
import 'computer_connect/transcript_file_checks.dart';
import 'computer_connect/transcript_file_opener.dart';
import 'device_chat_attachment_uploader.dart';
import 'turn_feedback/turn_feedback_footers.dart';

const String kDeviceAttachmentsNeedReconnect =
    'Reconnect to your computer to attach files.';

class DeviceChatScreen extends StatefulWidget {
  const DeviceChatScreen({
    super.key,
    required this.model,
    this.locationLabel,
    this.worktree,
    this.botConversations,
    this.speechRecognizer,
    this.attachmentPicker,
    this.cachedTranscript,
    this.startVoiceMode = false,
  });
  final DeviceChatsViewModel model;

  final bool startVoiceMode;
  final SpeechRecognizer? speechRecognizer;

  final AttachmentPicker? attachmentPicker;
  final String? locationLabel;
  final WorktreeActivityContext? worktree;

  final BotConversations? botConversations;
  final ({String chatKey, Widget preview})? cachedTranscript;
  @override
  State<DeviceChatScreen> createState() => _DeviceChatScreenState();
}

class _DeviceChatScreenState extends State<DeviceChatScreen>
    with WidgetsBindingObserver {
  late final _composer = TextEditingController(text: widget.model.draft);
  late final _fileLinks = DeviceTranscriptFileOpener(widget.model);
  late final _fileChecks = DeviceTranscriptFileChecks(
    files: widget.model.files,
    ref: () => widget.model.state?.ref,
    connection: widget.model,
    online: () => widget.model.online,
  );
  late final _composerSources = widget.model.composer.createSources(
    widget.model,
  );
  late final _reconnectNotice = widget.model.connection.reconnectNotice(
    foreground:
        WidgetsBinding.instance.lifecycleState == null ||
        WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed,
  );
  late final _changes = Listenable.merge([
    widget.model,
    _composerSources,
    _reconnectNotice,
  ]);
  final _scaffoldKey = GlobalKey<ScaffoldState>();
  late final _locationTarget = widget.model.state?.ref;
  late var _openingTranscript = widget.cachedTranscript;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _composer.addListener(_draftChanged);
    widget.model.addListener(_syncSelectedChat);
    _syncSelectedChat();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_attachments?.recoverLostMedia());
    });
    unawaited(widget.model.loadSettings());
  }

  ChatAttachmentController? _attachments;
  String? _attachmentsKey;

  void _syncSelectedChat() {
    final ref = widget.model.state?.ref;
    if (_openingTranscript?.chatKey != ref?.key) _openingTranscript = null;
    if (ref == null || ref.key == _attachmentsKey) return;
    final previous = _attachments;
    if (previous != null) _discardAttachments(previous);
    _attachmentsKey = ref.key;
    _attachments = ChatAttachmentController(
      uploader: DeviceChatAttachmentUploader(widget.model.attachments, ref),
      picker: widget.attachmentPicker ?? PlatformAttachmentPicker(),
      prepareUpload: _prepareAttachmentUpload,
    )..addListener(_onAttachmentsChanged);
  }

  Future<void> _prepareAttachmentUpload() async {
    if (!widget.model.online) {
      throw const DeviceLinkException(kDeviceAttachmentsNeedReconnect);
    }
  }

  void _discardAttachments(ChatAttachmentController attachments) {
    attachments.removeListener(_onAttachmentsChanged);
    unawaited(attachments.discardAll().whenComplete(attachments.dispose));
  }

  void _onAttachmentsChanged() {
    final attachments = _attachments;
    if (attachments == null || !mounted) return;
    final issue = attachments.takeIssue();
    final message =
        attachments.takeUploadError() ??
        (issue == null ? null : chatAttachmentIssueMessage(issue));
    if (message == null) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _send(DeviceChatRef chat, {required bool dictated}) async {
    final attachments = _attachmentsKey == chat.key ? _attachments : null;
    final drafts = attachments?.takeForSend() ?? const [];
    final sent = await widget.model.send(
      chat: chat,
      dictated: dictated,
      attachments: drafts,
    );
    if (sent || attachments == null || drafts.isEmpty) return;
    attachments.restore(drafts);
    if (!identical(_attachments, attachments)) {
      unawaited(attachments.discardAll());
    }
  }

  bool _routeVisible = false, _drawerOpen = false, _shellVisible = true;
  HomeBackHandlers? _backHandlers;
  AppLifecycleState? _lifecycle;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final navigation = HomeNavigationScope.maybeOf(context);
    final handlers = navigation?.backHandlers;
    if (handlers != _backHandlers) {
      _backHandlers?.remove(_consumeDrawerBack);
      _backHandlers = handlers;
      if (_drawerOpen) handlers?.add(_consumeDrawerBack);
    }
    _shellVisible = navigation?.contentVisible ?? true;
    _routeVisible = AppRouteScope.isCurrentOf(context);

    _lifecycle = WidgetsBinding.instance.lifecycleState;
    _syncVisibility();
  }

  bool _consumeDrawerBack() {
    final scaffold = _scaffoldKey.currentState;
    if (!_routeVisible || !_shellVisible || scaffold?.isEndDrawerOpen != true) {
      return false;
    }
    scaffold?.closeEndDrawer();
    return true;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _lifecycle = state;
    _syncVisibility();
  }

  void _syncVisibility() {
    final foreground =
        _lifecycle == null || _lifecycle == AppLifecycleState.resumed;
    _reconnectNotice.setForeground(foreground);
    widget.model.setTranscriptVisible(
      _routeVisible && _shellVisible && !_drawerOpen && foreground,
    );
  }

  void _draftChanged() => widget.model.setDraft(_composer.text);
  @override
  void dispose() {
    _fileChecks.dispose();
    _backHandlers?.remove(_consumeDrawerBack);
    WidgetsBinding.instance.removeObserver(this);
    widget.model.setTranscriptVisible(false);
    widget.model.removeListener(_syncSelectedChat);
    if (_attachments case final attachments?) _discardAttachments(attachments);
    _attachments = null;
    _composer.removeListener(_draftChanged);
    _composerSources.dispose();
    _reconnectNotice.dispose();
    _composer.dispose();
    super.dispose();
  }

  void _syncDraft() {
    final text = widget.model.draft;
    if (_composer.text != text) {
      _composer.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
    }
  }

  void _tabs() {
    final model = widget.model;
    unawaited(
      showChatTabsSheet(
        context,
        summaries: model.tabs,
        selectedChatId: model.state?.ref.id,
        chatState: model,
        resolveLiveState: () {
          final tabs = model.state?.openTabs ?? const [];
          return ChatTabsLiveState(
            working: {
              for (final tab in tabs)
                if (tab.running) tab.id,
            },
            unread: {
              for (final tab in tabs)
                if (tab.unread) tab.id,
            },
            needsAnswer: {
              for (final tab in tabs)
                if (tab.needsInput ||
                    model.pendingQuestionsFor(tab.id).isNotEmpty)
                  tab.id,
            },
          );
        },
        onSelect: (id) {
          final ref = model.tabs.where((t) => t.id == id).firstOrNull;
          if (ref != null && ref.key != model.state?.ref.key) {
            unawaited(model.open(ref));
          }
        },
        onNewChat: model.online && !model.creating
            ? () => unawaited(model.newTab())
            : null,
        onClose: model.online ? (id) => unawaited(model.closeTab(id)) : null,
        files: model.fileTabs,
        onOpenFile: (id) {
          final tab = model.fileTabs
              .where((t) => t.fileTabId == id)
              .firstOrNull;
          if (tab != null) unawaited(_openFile(tab));
        },
        more: switch (widget.botConversations) {
          final bot? => BotConversationsSection(
            conversations: bot,
            shownScopeId: model.state?.ref.worktreeId,
            onOpenPrimary: () => unawaited(model.open(bot.primary)),
            onOpen: (entry) => unawaited(_openBotEntry(bot, entry)),
          ),
          null => null,
        },
      ),
    );
  }

  Future<void> _openBotEntry(
    BotConversations bot,
    DeviceCoworkEntry entry,
  ) async {
    final route = ModalRoute.of(context);
    final problem = await bot.open(
      widget.model,
      entry,
      active: () => mounted && route?.isActive != false,
    );
    if (problem == null || !mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(problem)));
  }

  Future<void> _openFile(ComputerFileTab tab) async {
    final model = widget.model;
    final messenger = ScaffoldMessenger.of(context);
    void tell(String message) => messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
    if (!model.online) {
      tell('Reconnect to your computer to open this file.');
      return;
    }
    try {
      final location = await model.files.open(tab);
      if (!mounted) {
        location.close();
        return;
      }
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => DeviceFileScreen(model: model, location: location),
        ),
      );
    } on ComputerFileOutsideWorktree {
      tell("This file is outside the worktree, so it can't open here.");
    } on DeviceLinkException {
      tell("Couldn't open this file. Try again.");
    }
  }

  @override
  Widget build(BuildContext context) => DeviceChatSatisfactionHost(
    model: widget.model,
    child: TranscriptFileLinks(
      open: widget.worktree == null ? null : _openFileLink,
      files: _fileChecks,
      child: _chat(context),
    ),
  );

  void _openFileLink(String href) {
    final ref = widget.model.state?.ref;
    if (ref != null) unawaited(_fileLinks.open(context, ref, href));
  }

  Widget _chat(BuildContext context) => ListenableBuilder(
    listenable: _changes,
    builder: (context, _) {
      final model = widget.model;
      final state = model.state;
      final sources = _composerSources.current();
      final providedWorktree = widget.worktree;
      final worktree = state == null
          ? null
          : providedWorktree?.workspaceLocalId == state.ref.projectId &&
                providedWorktree?.localId == state.ref.worktreeId
          ? providedWorktree
          : const [
              'single-repo',
              'multi-repo',
            ].contains(model.activity.workspaceKind(state.ref.projectId))
          ? WorktreeActivityContext(
              workspaceLocalId: state.ref.projectId,
              localId: state.ref.worktreeId,
            )
          : null;
      _syncDraft();
      final questions = state == null
          ? const <AskUserQuestionState>[]
          : model.pendingQuestionsFor(state.ref.id);
      final openingTranscript = _openingTranscript;
      final cachedPreview = openingTranscript?.preview;
      final transcriptLoading =
          model.chats.loading &&
          (cachedPreview != null ||
              state == null ||
              (!state.hasMessages && questions.isEmpty));
      final notices = <Widget>[
        if (!model.online &&
            (!model.connection.reconnecting || _reconnectNotice.visible))
          _notice(
            model.connection.reconnecting
                ? 'Reconnecting… Your draft is kept.'
                : 'Connection lost. Your draft is kept.',
            action: model.connection.reconnecting
                ? null
                : CanopyButton(
                    label: 'Reconnect',
                    onPressed: model.connection.reconnect,
                    variant: CanopyButtonVariant.inline,
                  ),
          ),
        if (model.chats.pendingSend == null)
          if ((model.error ?? model.chats.error) case final String error)
            _notice(error),
        if (!model.chats.sending &&
            state != null &&
            model.chats.pendingSend?.ref.key == state.ref.key)
          _notice(
            model.chats.error ??
                'Delivery is not confirmed. Check before sending again.',
            action: Wrap(
              children: [
                CanopyButton(
                  label: 'Check delivery',
                  onPressed: model.online && !model.chats.loading
                      ? model.refreshChat
                      : null,
                  variant: CanopyButtonVariant.inline,
                ),
                CanopyButton(
                  label: 'Retry same message',
                  onPressed: model.online && !model.chats.sending
                      ? () => model.send(chat: state.ref, retry: true)
                      : null,
                  variant: CanopyButtonVariant.inline,
                ),
              ],
            ),
          ),
        if (!model.chats.sending &&
            model.chats.pendingSend != null &&
            model.chats.pendingSend!.ref.key != state?.ref.key)
          _notice(
            'Another chat has an unconfirmed message. Open it to check delivery.',
            action: CanopyButton(
              label: 'Open original chat',
              onPressed: model.online && !model.chats.loading
                  ? () {
                      final pending = model.chats.pendingSend;
                      if (pending != null) unawaited(model.open(pending.ref));
                    }
                  : null,
              variant: CanopyButtonVariant.inline,
            ),
          ),
        if (state?.closed == true)
          _notice('This chat is no longer open on your computer.'),
        if (state?.hasPendingDecision == true && questions.isEmpty)
          _notice('This turn needs a response on your computer.'),
        if (state?.runtimeError case final error?) _notice(error),
        if (model.composer.failure != null ||
            model.settingsCatalogError != null)
          DeviceSettingsNotice(model: model),
      ];
      final hasTabs =
          state != null &&
          (model.tabs.isNotEmpty || widget.botConversations != null);
      const transcriptBottomInset = CanopyOverlayAction.stackOffset;
      return CanopyScaffold(
        scaffoldKey: _scaffoldKey,
        onEndDrawerChanged: (open) {
          _drawerOpen = open;
          _backHandlers?.remove(_consumeDrawerBack);
          if (open) _backHandlers?.add(_consumeDrawerBack);
          _syncVisibility();
          if (open && state != null) unawaited(model.activity.load(state.ref));
        },
        endDrawer: worktree == null || state == null
            ? null
            : DeviceActivityDrawer(
                repository: model.activity,
                ref: state.ref,
                worktree: worktree,
                online: model.online,
                onBrowseFiles: () => unawaited(
                  Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => DeviceFileBrowserScreen.worktree(
                        model: model,
                        ref: state.ref,
                      ),
                    ),
                  ),
                ),
                onOpenPreview: switch (model.preview) {
                  final preview? => () => unawaited(
                    Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => ComputerPreviewScreen(
                          preview: preview,
                          projectId: state.ref.projectId,
                          worktreeId: state.ref.worktreeId,
                          computerName: model.connection.hostName,
                        ),
                      ),
                    ),
                  ),
                  null => null,
                },
              ),
        appBar: CanopyAppBar(
          leading: HomeMenuButton.maybeOf(context, designSystem: true),
          automaticallyImplyLeading: true,
          content: Text(
            state?.title ?? 'Chat',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          subtitle: ChatLocationSubtitle(
            glyph: CanopyGlyph.macbook,
            location: 'Computer chat',
            text:
                _locationTarget?.projectId == state?.ref.projectId &&
                    (widget.botConversations != null ||
                        _locationTarget?.worktreeId == state?.ref.worktreeId)
                ? widget.locationLabel
                : null,
            computer: model.connection.hostName,
          ),
          trailing: worktree != null
              ? CanopyIconButton(
                  key: const ValueKey('open-activity'),
                  glyph: CanopyGlyph.sidebar,
                  tooltip: 'Activity & files',
                  onPressed: () => _scaffoldKey.currentState?.openEndDrawer(),
                )
              : null,
        ),
        body: VoiceModeBinding(
          connection: model.connection,
          chat: state?.ref,
          title: state?.title,
          bot: state?.bot,
          attention: questions.isEmpty && state?.hasPendingDecision != true
              ? null
              : [
                  for (final question in questions) question.requestId,
                  if (state?.hasPendingDecision == true) 'decision',
                ].join('\n'),
          writable:
              model.online && state != null && !state.closed && !state.readOnly,
          autoStart: widget.startVoiceMode,
          builder: (context, voiceMode) => Stack(
            fit: StackFit.expand,
            children: [
              ExcludeSemantics(
                excluding: voiceMode.view != null,
                child: ChatVisualCover(
                  covered: voiceMode.view != null,
                  child: _body(
                    context,
                    voiceMode: voiceMode,
                    notices: notices,
                    questions: questions,
                    transcriptLoading: transcriptLoading,
                    openingTranscript: openingTranscript,
                    cachedPreview: cachedPreview,
                    hasTabs: hasTabs,
                    transcriptBottomInset: transcriptBottomInset,
                    sources: sources,
                  ),
                ),
              ),
              ?voiceMode.view,
            ],
          ),
        ),
      );
    },
  );

  Widget _body(
    BuildContext context, {
    required VoiceModeParts voiceMode,
    required List<Widget> notices,
    required List<AskUserQuestionState> questions,
    required bool transcriptLoading,
    required ({String chatKey, Widget preview})? openingTranscript,
    required Widget? cachedPreview,
    required bool hasTabs,
    required double transcriptBottomInset,
    required ({ComposerCommandSource commands, ComposerPluginsSource plugins})?
    sources,
  }) {
    final model = widget.model;
    final state = model.state;
    return Builder(
      builder: (context) => Padding(
        padding: CanopyScaffold.contentPaddingOf(
          context,
        ).copyWith(top: notices.isEmpty && !transcriptLoading ? 0 : null),
        child: ChatBody(
          transcript: LayoutBuilder(
            builder: (context, constraints) => Column(
              children: [
                if (notices.isNotEmpty)
                  ConstrainedBox(
                    constraints: BoxConstraints(
                      maxHeight: constraints.maxHeight / 2,
                    ),
                    child: SingleChildScrollView(
                      child: Column(children: notices),
                    ),
                  ),
                Expanded(
                  child: Stack(
                    children: [
                      if (transcriptLoading)
                        Positioned.fill(
                          child: openingTranscript == null
                              ? const ChatTranscriptLoading(
                                  key: ValueKey('device-transcript-loading'),
                                  label: 'Loading conversation…',
                                )
                              : openingTranscript.preview,
                        )
                      else if (state != null)
                        Positioned.fill(
                          child: ComputerChatVisuals(
                            feed: model.feed,
                            chat: state.ref,
                            online: model.online && model.chats.ready,
                            child: AttachmentThumbnailScope(
                              thumbnails: model.attachmentThumbnails,
                              child: DevicePipelineChatActivity(
                                repository: model.activity.pipelines,
                                ref: widget.worktree == null ? null : state.ref,
                                online: model.online && model.chats.ready,
                                builder: (footers) => DeviceTurnFeedbackFooters(
                                  ref: state.ref,
                                  header: state.header,
                                  workspaceKind: model.activity.workspaceKind(
                                    state.ref.projectId,
                                  ),
                                  footers: footers,
                                  builder: (footers) => ComputerChatFeedView(
                                    turnFooters: footers,
                                    key: ValueKey(
                                      'device-chat-transcript-${state.ref.key}',
                                    ),
                                    chatId: state.ref.id,
                                    onForkResponse: state.readOnly
                                        ? null
                                        : model.forkResponse,
                                    forkEnabled:
                                        model.online &&
                                        model.chats.ready &&
                                        !state.closed,
                                    topContentInset: notices.isEmpty
                                        ? CanopyScaffold.contentPaddingOf(
                                            context,
                                          ).top
                                        : 0,
                                    bottomActionInset: transcriptBottomInset,
                                    feed: model.feed,
                                    landingPlaceholder: cachedPreview,
                                    onInitialLanding: () =>
                                        _openingTranscript = null,
                                    onToggleTurn: model.toggleTurn,
                                    onLoadOlder:
                                        state.header?.hasOlder == true &&
                                            model.online
                                        ? () =>
                                              unawaited(model.chats.loadOlder())
                                        : null,
                                    loadingOlder: model.chats.loadingOlder,
                                    trailing: [
                                      for (final question in questions)
                                        PendingQuestionCard(
                                          key: ValueKey(
                                            'question-${question.requestId}',
                                          ),
                                          request: question,
                                          onSubmit:
                                              model.online && !model.deciding
                                              ? (answers) => unawaited(
                                                  model.answer(
                                                    question.requestId,
                                                    answers,
                                                  ),
                                                )
                                              : null,
                                          onDismiss: () => unawaited(
                                            model.dismissQuestion(
                                              question.requestId,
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
                      if (hasTabs)
                        Positioned(
                          key: const ValueKey('chat-tabs-overlay'),
                          right: CanopyOverlayAction.gutter,
                          bottom: 0,
                          child: ChatTabsFab(
                            hasUnread: state!.hasUnreadTabs,
                            needsAnswer: state.openTabs.any(
                              (tab) => tab.needsInput,
                            ),
                            onPressed: _tabs,
                          ),
                        ),
                      Positioned(
                        key: const ValueKey('chat-work-overlay'),
                        left: CanopyOverlayAction.gutter,
                        right:
                            CanopyOverlayAction.gutter +
                            (hasTabs ? CanopyOverlayAction.stackOffset : 0),
                        bottom: 0,
                        child: DeviceWorkComposer(
                          model: model,
                          builder: (drawer) =>
                              drawer ?? const SizedBox.shrink(),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          composer: SingleChildScrollView(
            reverse: true,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                ?voiceMode.notice,
                VoiceComposerBinding(
                  draft: _composer,
                  target: state?.ref.key,
                  active:
                      model.online &&
                      state?.closed != true &&
                      voiceMode.bar == null,
                  recognizer: widget.speechRecognizer,
                  builder: (context, voice) => ChatInput(
                    key: const ValueKey('device-chat-composer'),
                    voiceModeButton: voiceMode.button,
                    voiceModeRow: voiceMode.bar,
                    controller: _composer,
                    sending: model.chats.sending,
                    enabled: model.canSend,
                    hintText: model.chats.pendingSend != null
                        ? 'Check delivery before sending…'
                        : null,
                    promptSuggestion: offeredPromptSuggestion(
                      suggestion: state?.promptSuggestion,
                      canSend: model.canSend,
                      sendPending: model.chats.pendingSend != null,
                    ),
                    voice: voice,
                    voiceEnabled: model.online && state?.closed != true,
                    onSend: () {
                      if (state == null ||
                          model.state?.ref.key != state.ref.key) {
                        return;
                      }
                      final dictated = voice.dictated;
                      unawaited(voice.abandon());
                      unawaited(_send(state.ref, dictated: dictated));
                    },
                    controls: deviceComposerControls(model, state?.ref),
                    commands: sources?.commands,
                    plugins: sources?.plugins,
                    actionsEnabled: model.online,
                    attachments: switch (_attachments) {
                      final attachments? => chatInputAttachmentsFor(
                        attachments,
                      ),
                      null => null,
                    },
                    attachmentsUnavailableReason: model.online
                        ? null
                        : kDeviceAttachmentsNeedReconnect,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _notice(String text, {Widget? action}) => Padding(
    padding: const EdgeInsets.fromLTRB(20, 8, 20, 0),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        InlineNotice(glyph: CanopyGlyph.circleInfo, state: text),
        ?action,
      ],
    ),
  );
}
