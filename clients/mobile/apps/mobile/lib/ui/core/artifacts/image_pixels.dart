import 'dart:typed_data';
import 'dart:ui' as ui;

Future<int> imagePixels(Uint8List bytes) async {
  final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
  try {
    final image = await ui.ImageDescriptor.encoded(buffer);
    final pixels = image.width * image.height;
    image.dispose();
    return pixels;
  } finally {
    buffer.dispose();
  }
}
