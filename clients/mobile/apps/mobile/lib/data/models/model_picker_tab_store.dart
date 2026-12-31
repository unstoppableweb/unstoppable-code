abstract interface class ModelPickerTabStore {
  Future<String?> read();

  Future<void> write(String tab);
}
