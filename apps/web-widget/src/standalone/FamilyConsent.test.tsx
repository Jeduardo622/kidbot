import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConsentForm, Players, type Setup } from './FamilySetup.js';
vi.mock('./api.js', () => ({ api: vi.fn() }));
afterEach(cleanup);
const setup: Setup = {
  notice: { id: 'notice', digest: 'digest', text: 'Synthetic parent notice' },
  attempts: [{ id: 'a', state: 'renewal_required' }],
  receipts: [{ id: 'fresh-receipt', purposes: ['core_play', 'metadata_history'] }],
  children: [
    {
      id: 'child',
      state: 'suspended',
      ageBand: '4-6',
      preset: 'blue_fox',
      version: 3,
      bindings: {},
      permissions: {
        core_play: { state: 'renewal_required', epoch: 1, availableReceiptId: 'fresh-receipt' },
        metadata_history: { state: 'revoked', epoch: null, availableReceiptId: null },
      },
    },
  ],
};
const perform = (action: () => Promise<void>) => action();
it('reports an obsolete binding and offers only usable evidence for the chosen player', () => {
  const stepUp = vi.fn();
  render(<Players setup={setup} stepUp={stepUp} perform={perform} refresh={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Manage player'), { target: { value: 'child' } });
  expect(screen.getByText(/Core play · Renewal required/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Enable Activity history' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Enable Core play' }));
  expect(stepUp).toHaveBeenCalledWith('profile.enable', ['child', 'core_play', 'fresh-receipt', 3]);
});
it('only binds affirmative player-specific choices when the receipt covers optional purposes', () => {
  const stepUp = vi.fn();
  render(<Players setup={setup} stepUp={stepUp} perform={perform} refresh={vi.fn()} />);
  fireEvent.click(screen.getByLabelText('This consent covers this player'));
  fireEvent.click(screen.getByRole('button', { name: 'Create player' }));
  expect(stepUp).toHaveBeenLastCalledWith('profile.create', [
    'fresh-receipt',
    '7-9',
    'blue_fox',
    true,
    'core_play',
  ]);
  fireEvent.click(screen.getByLabelText('Activity history'));
  fireEvent.click(screen.getByRole('button', { name: 'Create player' }));
  expect(stepUp).toHaveBeenLastCalledWith('profile.create', [
    'fresh-receipt',
    '7-9',
    'blue_fox',
    true,
    'core_play',
    'metadata_history',
  ]);
});
it('makes renewal and verifier status visible to keyboard and screen-reader users', () => {
  render(<ConsentForm setup={setup} stepUp={vi.fn()} perform={perform} refresh={vi.fn()} />);
  expect(screen.getByRole('status').textContent).toMatch(/renewal required/i);
  expect(
    (screen.getByRole('button', { name: 'Verify parental consent' }) as HTMLButtonElement).disabled,
  ).toBe(true);
});
