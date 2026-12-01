import {
  MAX_HOST_PORTS,
  parseEgressAllowedHosts as sharedEgressParser,
  parseHostPorts,
  parseHostPortsInput as sharedPortsInputParser,
} from '@canopy/protocol/canopy-core/core';
import { parseEgressAllowedHosts } from '@/lib/cloud/egress-allowed-hosts';
import { parseWorkspaceSettingsPatch } from '@/lib/cloud/workspace-settings-input';
import { parseHostPortsInput } from '@/components/chat/CloudWorkspaceSettingsDialog';

// CAN-7053: a cloud project's egress hosts and host ports are validated by one
// shared parser, in @canopy/protocol, wherever they are entered or carried:
// the web's REST and web core boundary, the web and desktop dialogs, and the
// desktop relay. These pin that the web's paths are that parser, not a copy,
// and that the web's answers are unchanged.

describe('cloud project settings input, shared with desktop (CAN-7053)', () => {
  it("the web's paths are the shared parsers themselves", () => {
    expect(parseEgressAllowedHosts).toBe(sharedEgressParser);
    expect(parseHostPortsInput).toBe(sharedPortsInputParser);
  });

  it('the REST and web core boundary refuses host ports with its own words, through the shared parser', () => {
    expect(parseHostPorts([3000, 3000, 8080])).toEqual({
      ok: true,
      ports: [3000, 8080],
    });
    expect(parseWorkspaceSettingsPatch({ hostPorts: [3000, 3000] })).toEqual({
      ok: true,
      patch: { hostPorts: [3000] },
    });
    expect(parseWorkspaceSettingsPatch({ hostPorts: [0] })).toEqual({
      ok: false,
      error: 'hostPorts must be integers between 1 and 65535',
    });
    expect(parseWorkspaceSettingsPatch({ hostPorts: [1, 2, 3, 4, 5] })).toEqual(
      {
        ok: false,
        error: `hostPorts allows at most ${MAX_HOST_PORTS} ports`,
      },
    );
    expect(parseWorkspaceSettingsPatch({ hostPorts: null })).toEqual({
      ok: true,
      patch: { hostPorts: [] },
    });
  });

  it("the dialogs' ports field reads as before", () => {
    expect(parseHostPortsInput(' 3000, 8080 ,3000 ')).toEqual({
      ok: true,
      ports: [3000, 8080],
    });
    expect(parseHostPortsInput('')).toEqual({ ok: true, ports: [] });
    expect(parseHostPortsInput('70000, abc')).toEqual({
      ok: false,
      error: 'Ports must be between 1 and 65535.',
    });
    expect(parseHostPortsInput('3000, abc')).toEqual({
      ok: false,
      error: '"abc" is not a port number.',
    });
    expect(parseHostPortsInput('1, 2, 3, 4, 5')).toEqual({
      ok: false,
      error: 'At most 4 ports can be exposed.',
    });
  });

  it('egress hosts read as before', () => {
    expect(parseEgressAllowedHosts([' Example.COM ', 'example.com'])).toEqual({
      ok: true,
      hosts: ['example.com'],
    });
    for (const host of [
      'https://example.com',
      'example.com:443',
      '*.example.com',
      '',
    ])
      expect(parseEgressAllowedHosts([host])).toEqual({
        ok: false,
        error: 'Enter hostnames without URLs, ports, or wildcards.',
      });
    expect(
      parseEgressAllowedHosts(Array.from({ length: 65 }, (_, i) => `h${i}.io`)),
    ).toEqual({ ok: false, error: 'Enter at most 64 hostnames.' });
  });
});
