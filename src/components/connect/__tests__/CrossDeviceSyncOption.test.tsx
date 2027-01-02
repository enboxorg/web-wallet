import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrossDeviceSyncOption, CrossDeviceSyncOptions } from '../CrossDeviceSyncOption';

describe('CrossDeviceSyncOption', () => {
  it('lists unique collections by URI with curated action labels, hides support plumbing beside record scopes, and shows decryption note on Records.Read', () => {
    const onChange = vi.fn();
    render(
      <CrossDeviceSyncOption
        mode="inherit"
        originDisplay="notes.example"
        checked={true}
        onChange={onChange}
        inheritedModules={[
          {
            moduleUri        : 'https://a.example/modules/notes/v1',
            scopes           : [
              { interface: 'Records', method: 'Read', module: 'https://a.example/modules/notes/v1' },
              { interface: 'Records', method: 'Write', module: 'https://a.example/modules/notes/v1' },
              { interface: 'Messages', method: 'Read', module: 'https://a.example/modules/notes/v1' },
              { interface: 'Modules', method: 'Query', module: 'https://a.example/modules/notes/v1' },
            ],
            extendsRequested : true,
          },
          {
            moduleUri        : 'https://b.example/modules/notes/v1',
            scopes           : [{ interface: 'Records', method: 'Write', module: 'https://b.example/modules/notes/v1' }],
            extendsRequested : false,
          },
          {
            moduleUri        : 'https://b.example/modules/notes/v1',
            scopes           : [{ interface: 'Records', method: 'Write', module: 'https://b.example/modules/notes/v1' }],
            extendsRequested : false,
          },
        ]}
      />,
    );

    // Count reflects unique module URIs even when both share the leaf name "Notes".
    const checkbox = screen.getByRole('checkbox', {
      name: 'Also carry over 2 previously approved collections for notes.example',
    });
    expect(checkbox).toBeChecked();
    expect(screen.getByText('a.example/modules/notes/v1')).toBeInTheDocument();
    expect(screen.getByText('b.example/modules/notes/v1')).toBeInTheDocument();
    expect(screen.getByText('Additional access: View, Add or edit')).toBeInTheDocument();
    expect(screen.queryByText(/Sync changes|Inspect setup/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Includes decryption keys where encrypted/i)).toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('caps inherited list to 4 rows, surfaces support-only scopes, and omits decryption-key notice without Records.Read', () => {
    render(
      <CrossDeviceSyncOption
        mode="inherit"
        originDisplay="notes.example"
        checked={false}
        onChange={vi.fn()}
        inheritedModules={[
          {
            moduleUri        : 'https://enbox.id/modules/list-1/v1',
            scopes           : [{ interface: 'Messages', method: 'Read', module: 'https://enbox.id/modules/list-1/v1' }],
            extendsRequested : false,
          },
          ...[2, 3, 4, 5].map((n) => ({
            moduleUri        : `https://enbox.id/modules/list-${n}/v1`,
            scopes           : [{ interface: 'Records', method: 'Write', module: `https://enbox.id/modules/list-${n}/v1` }],
            extendsRequested : false,
          })),
        ]}
      />,
    );

    expect(screen.getByRole('checkbox', {
      name: 'Also carry over 5 previously approved collections for notes.example',
    })).not.toBeChecked();
    expect(screen.getByText('Sync changes')).toBeInTheDocument();
    expect(screen.getByText('and 1 more')).toBeInTheDocument();
    expect(screen.queryByText(/Includes decryption keys/i)).not.toBeInTheDocument();
    expect(screen.getByText('This device gets its own revocable keys.')).toBeInTheDocument();
  });

  it('renders synced collection names, disambiguates colliding names in fan-out mode, and hides empty options', () => {
    const onChange = vi.fn();
    const { rerender, container } = render(
      <CrossDeviceSyncOption
        mode="fanout"
        originDisplay="notes.example"
        deviceCount={2}
        moduleUris={[
          'https://a.example/modules/notes/v1',
          'https://b.example/modules/notes/v1',
          'https://enbox.id/modules/goals/v1',
        ]}
        checked={true}
        onChange={onChange}
      />,
    );

    const checkbox = screen.getByRole('checkbox', {
      name: 'Also approve on your 2 other active notes.example devices',
    });
    expect(checkbox).toBeChecked();
    expect(screen.getByText(/Notes \(a\.example\), Notes \(b\.example\), Goals\./i)).toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(false);

    rerender(
      <CrossDeviceSyncOptions
        originDisplay="notes.example"
        inheritanceModules={[]}
        inheritChecked={true}
        onInheritChange={vi.fn()}
        fanOutDeviceCount={0}
        fanOutModuleUris={[]}
        fanOutChecked={true}
        onFanOutChange={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
