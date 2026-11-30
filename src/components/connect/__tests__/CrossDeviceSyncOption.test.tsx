import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrossDeviceSyncOption } from '../CrossDeviceSyncOption';

describe('CrossDeviceSyncOption', () => {
  it('lists unique collections by URI with actions, escalation prefix, and decryption note in inherit mode', () => {
    const onChange = vi.fn();
    render(
      <CrossDeviceSyncOption
        mode="inherit"
        originDisplay="briand.app"
        checked={true}
        onChange={onChange}
        inheritedModules={[
          {
            moduleUri        : 'https://a.example/modules/notes/v1',
            actions          : ['Read', 'Write'],
            extendsRequested : true,
          },
          {
            moduleUri : 'https://b.example/modules/notes/v1',
            actions   : ['Write'],
          },
          {
            moduleUri : 'https://b.example/modules/notes/v1',
            actions   : ['Write'],
          },
        ]}
      />,
    );

    // Count reflects unique module URIs even when both share the leaf name "Notes".
    const checkbox = screen.getByRole('checkbox', {
      name: 'Also carry over 2 previously approved collections for briand.app',
    });
    expect(checkbox).toBeChecked();
    expect(screen.getByText('a.example/modules/notes/v1')).toBeInTheDocument();
    expect(screen.getByText('b.example/modules/notes/v1')).toBeInTheDocument();
    expect(screen.getByText('Additional access: Read, Write')).toBeInTheDocument();
    expect(screen.getByText(/Includes decryption keys where encrypted/i)).toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('caps inherited list to 4 rows and omits decryption-key notice for write-only inheritance', () => {
    render(
      <CrossDeviceSyncOption
        mode="inherit"
        originDisplay="briand.app"
        checked={false}
        onChange={vi.fn()}
        inheritedModules={[1, 2, 3, 4, 5].map((n) => ({
          moduleUri : `https://enbox.id/modules/list-${n}/v1`,
          actions   : ['Write'],
        }))}
      />,
    );

    expect(screen.getByRole('checkbox', {
      name: 'Also carry over 5 previously approved collections for briand.app',
    })).not.toBeChecked();
    expect(screen.getByText('and 1 more')).toBeInTheDocument();
    expect(screen.queryByText(/Includes decryption keys/i)).not.toBeInTheDocument();
    expect(screen.getByText('This device gets its own revocable keys.')).toBeInTheDocument();
  });

  it('renders synced collection names and device count in fan-out mode', () => {
    const onChange = vi.fn();
    render(
      <CrossDeviceSyncOption
        mode="fanout"
        originDisplay="briand.app"
        deviceCount={2}
        moduleUris={[
          'https://enbox.id/modules/places/v1',
          'https://enbox.id/modules/goals/v1',
        ]}
        checked={true}
        onChange={onChange}
      />,
    );

    const checkbox = screen.getByRole('checkbox', {
      name: 'Also approve on your 2 other active briand.app devices',
    });
    expect(checkbox).toBeChecked();
    expect(screen.getByText(/Places, Goals\./i)).toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
