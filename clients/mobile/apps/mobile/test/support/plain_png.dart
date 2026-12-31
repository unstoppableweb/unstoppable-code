import 'dart:io';
import 'dart:typed_data';

Uint8List plainPng(int width, int height) {
  final row = 1 + (width + 7) ~/ 8;
  final file = BytesBuilder()
    ..add(const [137, 80, 78, 71, 13, 10, 26, 10])
    ..add(
      _chunk('IHDR', [..._uint32(width), ..._uint32(height), 1, 0, 0, 0, 0]),
    )
    ..add(_chunk('IDAT', zlib.encode(Uint8List(row * height))))
    ..add(_chunk('IEND', const []));
  return file.takeBytes();
}

List<int> _uint32(int value) =>
    (ByteData(4)..setUint32(0, value)).buffer.asUint8List();

List<int> _chunk(String type, List<int> data) {
  final body = [...type.codeUnits, ...data];
  return [..._uint32(data.length), ...body, ..._uint32(_crc32(body))];
}

int _crc32(List<int> bytes) {
  var crc = 0xffffffff;
  for (final byte in bytes) {
    crc ^= byte;
    for (var bit = 0; bit < 8; bit++) {
      crc = crc.isOdd ? (crc >> 1) ^ 0xedb88320 : crc >> 1;
    }
  }
  return crc ^ 0xffffffff;
}
