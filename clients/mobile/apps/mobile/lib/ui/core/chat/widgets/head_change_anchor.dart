import 'package:mobile/ui/core/chat/widgets/head_change_anchor_policy.dart';

class HeadChangeAnchor {
  String? messageId;
  double? viewportOffset;
  double? pixels;
  double? maxScrollExtent;
  int version = 0;
  bool restoreScheduled = false;

  void captureAcrossChange({
    required ({double pixels, double maxScrollExtent, double viewportExtent})?
    scroll,
    required List<String> currentIds,
    required List<String> previousIds,
    required AnchorRowLayout? Function(String messageId) layoutOf,
  }) {
    final pendingMessageId = restoreScheduled ? messageId : null;
    final pendingViewportOffset = viewportOffset;
    version += 1;
    restoreScheduled = false;
    messageId = null;
    viewportOffset = null;
    if (scroll != null) {
      pixels = scroll.pixels;
      maxScrollExtent = scroll.maxScrollExtent;
      final anchor = selectReaderAnchor(
        currentIds: currentIds,
        previousIds: previousIds,
        layoutOf: layoutOf,
        viewportExtent: scroll.viewportExtent,
      );
      messageId = anchor?.messageId;
      viewportOffset = anchor?.viewportOffset;
    }
    final startPixels = pixels;
    if (pendingMessageId != null &&
        pendingViewportOffset != null &&
        startPixels != null &&
        currentIds.contains(pendingMessageId)) {
      messageId = pendingMessageId;
      viewportOffset = pendingViewportOffset;
      final top = layoutOf(pendingMessageId)?.top;
      if (top != null) pixels = startPixels + top - pendingViewportOffset;
    }
  }

  void clear() {
    version += 1;
    restoreScheduled = false;
    messageId = null;
    viewportOffset = null;
    pixels = null;
    maxScrollExtent = null;
  }
}
