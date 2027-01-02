export interface CopilotReceiptStorage {
  write(path: string, contents: string): Promise<void>;
  syncDirectory(directory: string): Promise<void>;
}
