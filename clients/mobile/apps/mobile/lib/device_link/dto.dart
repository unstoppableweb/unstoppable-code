import 'dart:typed_data';
import 'desktop/message_codec.dart';

Object? deviceChatDto(Object? value) {
  if (identical(value, desktopUndefined)) return null;
  if (value is Map<String, dynamic>) {
    return <String, dynamic>{
      for (final entry in value.entries)
        if (!identical(entry.value, desktopUndefined))
          entry.key: deviceChatDto(entry.value),
    };
  }
  if (value is Uint8List) return value;
  if (value is List) return value.map(deviceChatDto).toList();
  return value;
}
