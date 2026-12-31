import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/chat/view_models/attachment_thumbnail_cache.dart';

class AttachmentThumbnailScope
    extends InheritedNotifier<AttachmentThumbnailCache> {
  const AttachmentThumbnailScope({
    super.key,
    required AttachmentThumbnailCache thumbnails,
    required super.child,
  }) : super(notifier: thumbnails);

  static AttachmentThumbnailCache? maybeOf(BuildContext context) => context
      .dependOnInheritedWidgetOfExactType<AttachmentThumbnailScope>()
      ?.notifier;
}
