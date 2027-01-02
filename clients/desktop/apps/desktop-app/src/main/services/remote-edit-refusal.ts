import { classifyError } from '@canopy/protocol/app-errors/classification';

export function remoteEditRefused(): Error {
  return classifyError(
    new Error("This message can't be edited from another computer."),
    'input.remote_edit_refused',
  );
}
