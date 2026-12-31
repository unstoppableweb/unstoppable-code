import type { ServiceCommandRunner } from '../system-commands';

export const LINUX_COMMAND_ENVIRONMENT = {
  SYSTEMD_PAGER: '',
  SYSTEMD_COLORS: '0',
  LC_ALL: 'C',
};

export function linuxCommandRunner(
  run: ServiceCommandRunner,
): ServiceCommandRunner {
  return (command, args, options) =>
    run(command, args, { ...options, environment: LINUX_COMMAND_ENVIRONMENT });
}
