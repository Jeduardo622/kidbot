import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceBar } from '../components/VoiceBar.js';
import { ActivityTransport } from '../utils/useToolCall.js';
import { PlayActivities } from './PlayActivities.js';
import * as http from './api.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { openai?: unknown }).openai;
});

it('discards arriving activity results when the browser storage context has switched players', async () => {
  const lost = vi.fn();
  vi.spyOn(http, 'api').mockImplementation(async (path) => {
    if (path === '/play/jobs')
      return {
        id: '00000000-0000-4000-8000-000000000001',
        state: 'completed',
        result: { blocked: false, persona: 'robot', text: 'A prior player reply' },
      };
    if (path === '/play/session') return { viewId: 'replacement' };
    throw new Error('Unexpected play route');
  });
  render(
    <PlayActivities
      view={{ viewId: 'initial', ageBand: '4-6', preset: 'blue_fox', expiresAtMs: 600000, version: 1 }}
      onAccessLost={lost}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('A prior player reply')).toBeNull();
});

it('uses independent play transport and exposes typed play without starting browser speech', async () => {
  const host = vi.fn();
  (window as { openai?: unknown }).openai = { callTool: host };
  const play = vi
    .fn()
    .mockResolvedValue({ structuredContent: { blocked: false, persona: 'robot', text: 'Orbit!' } });
  render(
    <ActivityTransport.Provider value={play}>
      <VoiceBar />
    </ActivityTransport.Provider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  expect(await screen.findByText('Orbit!')).toBeTruthy();
  expect(play).toHaveBeenCalledTimes(1);
  expect(host).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /voice input|replay/i })).toBeNull();
});
