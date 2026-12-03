import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Parent } from './Parent.js';
import { api } from './api.js';

vi.mock('./api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api.js')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('removes visible parent settings at the authoritative deadline without background authentication', async () => {
  vi.useFakeTimers();
  const responses: Record<string, unknown> = {
    '/parent/me': { sharedDevice: true, version: 1, remainingMs: 5000 },
    '/parent/setup': {
      notice: { id: 'notice', digest: 'digest', text: 'Private family notice' },
      children: [],
      receipts: [],
      attempts: [],
    },
    '/parent/devices': { devices: [] },
    '/parent/action': null,
  };
  vi.mocked(api).mockImplementation(async (path) => responses[path] as never);
  await act(async () => {
    render(<Parent playOrigin="https://play.invalid" />);
  });
  expect(screen.getByText('Private family notice')).toBeTruthy();
  const calls = vi.mocked(api).mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(screen.queryByText('Private family notice')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Parent sign in' })).toBeTruthy();
  expect(api).toHaveBeenCalledTimes(calls);
});
