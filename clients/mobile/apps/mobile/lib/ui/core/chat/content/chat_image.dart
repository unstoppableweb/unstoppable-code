import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_mini_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/data/models/chat_content.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/chat/content/chat_content_scope.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/file_viewer/file_image_screen.dart';
import 'package:mobile/ui/core/typography.dart';

Uint8List? _inlineBytes(ChatPart part) {
  final url = part.data?['dataUrl'];
  if (url is! String) return null;
  try {
    return UriData.parse(url).contentAsBytes();
  } on FormatException {
    return null;
  }
}

ChatImageRef? _imageRef(ChatPart part) {
  final messageId = part.data?['messageId'];
  final ordinal = part.data?['ordinal'];
  return messageId is String && ordinal is int
      ? (messageId: messageId, ordinal: ordinal)
      : null;
}

class ChatImage extends StatefulWidget {
  const ChatImage({super.key, required this.part});

  final ChatPart part;

  @override
  State<ChatImage> createState() => _ChatImageState();
}

class _ChatImageState extends State<ChatImage> {
  static const double _maxHeight = 360;
  static const double _loadingHeight = 160;

  ChatContentSource? _source;
  Uint8List? _bytes;
  ChatContentProblem? _problem;
  Object? _reading;
  bool _online = false;

  @override
  void initState() {
    super.initState();
    _bytes = _inlineBytes(widget.part);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final source = ChatContentScope.maybeOf(context);
    final online = ChatContentScope.onlineOf(context);
    final returned =
        online &&
        !_online &&
        (_problem == ChatContentProblem.offline ||
            _problem == ChatContentProblem.outdatedHost);
    _online = online;
    if (source == _source && !returned) return;
    _source = source;
    _start();
  }

  @override
  void didUpdateWidget(ChatImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    final inline = widget.part.data?['dataUrl'];
    if (_imageRef(oldWidget.part) == _imageRef(widget.part) &&
        oldWidget.part.data?['dataUrl'] == inline) {
      return;
    }
    _bytes = _inlineBytes(widget.part);
    _start();
  }

  void _start() {
    _reading = null;
    _problem = null;
    if (_bytes != null) return;
    final source = _source;
    final image = _imageRef(widget.part);
    if (source == null || image == null) {
      _problem = ChatContentProblem.unavailable;
      return;
    }
    _bytes = source.heldImage(image);
    if (_bytes != null) return;
    unawaited(_read(source, image));
  }

  Future<void> _read(ChatContentSource source, ChatImageRef image) async {
    final reading = _reading = Object();
    Uint8List? bytes;
    ChatContentProblem? problem;
    try {
      bytes = await source.image(image);
    } on ChatContentException catch (error) {
      problem = error.problem;
    }
    if (!mounted || _reading != reading) return;
    setState(() {
      _reading = null;
      _bytes = bytes;
      _problem = problem;
    });
  }

  void _drop(Uint8List bytes) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _bytes != bytes) return;
      if (_imageRef(widget.part) case final image?) _source?.forgetImage(image);
      setState(() {
        _bytes = null;
        _problem = ChatContentProblem.damaged;
      });
    });
  }

  String get _label {
    for (final key in const ['alt', 'name']) {
      final value = widget.part.data?[key];
      if (value is String && value.trim().isNotEmpty) return value.trim();
    }
    return 'Image';
  }

  @override
  Widget build(BuildContext context) {
    final bytes = _bytes;
    final problem = _problem;
    final Widget child;
    if (bytes != null) {
      child = _picture(context, bytes);
    } else if (problem != null) {
      child = _trouble(context, problem);
    } else {
      child = Semantics(
        label: '$_label, loading',
        child: const CanopySkeleton(
          key: ValueKey('chat-image-loading'),
          child: SizedBox(
            width: _loadingHeight * 1.5,
            height: _loadingHeight,
            child: CanopySkeletonBlock(radius: AppRadii.lg),
          ),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: child,
    );
  }

  Widget _picture(BuildContext context, Uint8List bytes) {
    void open() => unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => FileImageScreen(bytes: bytes, label: _label),
        ),
      ),
    );
    return Semantics(
      button: true,
      label: 'Open $_label',
      excludeSemantics: true,
      onTap: open,
      child: GestureDetector(
        onTap: open,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            minWidth: 44,
            minHeight: 44,
            maxHeight: _maxHeight,
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(AppRadii.lg),
            child: Image.memory(
              bytes,
              cacheHeight: (_maxHeight * MediaQuery.devicePixelRatioOf(context))
                  .ceil(),
              fit: BoxFit.contain,
              gaplessPlayback: true,
              errorBuilder: (_, _, _) {
                _drop(bytes);
                return const SizedBox.shrink();
              },
            ),
          ),
        ),
      ),
    );
  }

  Widget _trouble(BuildContext context, ChatContentProblem problem) {
    final source = _source;
    final image = _imageRef(widget.part);
    return Row(
      key: const ValueKey('chat-image-problem'),
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: Text(
            '$_label · ${chatContentProblemText(problem, 'image')}',
            style: AppTypography.bodySmall.copyWith(
              color: AppColors.of(context).foregroundSecondary,
            ),
          ),
        ),
        if (source != null && image != null)
          CanopyMiniButton(
            label: 'Try again',
            glyph: CanopyGlyph.arrowRotateClockwise,
            onPressed: () {
              setState(() {
                _bytes = null;
                _problem = null;
              });
              unawaited(_read(source, image));
            },
          ),
      ],
    );
  }
}
