export class FileReadRefusedError extends Error {
  override readonly name = 'FileReadRefusedError';
}

export const FILE_COMPUTER_NOT_CONNECTED =
  "Couldn't open this file. The computer isn't connected.";
