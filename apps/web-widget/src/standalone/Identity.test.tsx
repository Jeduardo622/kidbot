import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ParentAuthentication, ParentAccountSettings } from './Identity.js';
import { api } from './api.js';

vi.mock('./api.js', () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

it('only presents a generic parent entry and resumes interrupted recovery without child selectors', async () => {
  vi.mocked(api).mockResolvedValue({ state: 'cooling', until: Date.UTC(2027, 0, 1) });
  render(<ParentAuthentication onAuthenticated={() => undefined} />);
  expect(screen.getByRole('button', { name: /create an account or sign in/i })).toBeTruthy();
  expect(api).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /recover my account/i }));
  expect(await screen.findByText(/security waiting period/i)).toBeTruthy();
  expect(vi.mocked(api).mock.calls.map((c) => c[0])).toEqual(['/parent/recovery/status']);
});

it('restores exact requested action without creating or displaying a recovery code before explicit confirmation', async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ pendingContact: false, pendingFactor: false })
    .mockResolvedValueOnce({ savedCode: 'synthetic-displayed-once' });
  render(
    <ParentAccountSettings
      onLogout={() => undefined}
      pendingAction={{ action: 'identity.recovery-code', parts: [] }}
    />,
  );
  expect(screen.queryByText('synthetic-displayed-once')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /confirm new recovery code/i }));
  expect(await screen.findByText('synthetic-displayed-once')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /hide recovery code/i }));
  expect(screen.queryByText('synthetic-displayed-once')).toBeNull();
});

it.each([
  ['needs_private_review', /private recovery review/i],
  ['sign_in_to_finish', /sign in with your replacement passkey/i],
])(
  'resumes an interrupted %s transaction without soliciting new evidence',
  async (state, message) => {
    vi.mocked(api).mockResolvedValue({ state });
    render(<ParentAuthentication onAuthenticated={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /recover my account/i }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  },
);
