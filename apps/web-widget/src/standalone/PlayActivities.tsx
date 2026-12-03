import { useCallback, useEffect, useRef, useState } from 'react';
import { VoiceBar } from '../components/VoiceBar.js';
import { ComicBoard } from '../components/ComicBoard.js';
import { ColoringBook } from '../components/ColoringBook.js';
import { ScienceLab } from '../components/ScienceLab.js';
import { ActivityErrorBoundary } from '../components/ActivityErrorBoundary.js';
import { ActivityTransport, type PlayToolTransport } from '../utils/useToolCall.js';
import { defaultSessionContext, type AgeBand } from '../utils/sessionContext.js';
import { api, ApiError } from './api.js';

const activities = {
  voice_chat: { activity: 'voice', fields: ['text', 'persona', 'history'] },
  story_panels: { activity: 'story', fields: ['theme', 'panels', 'continueFrom'] },
  coloring_outline: { activity: 'coloring', fields: ['scene', 'style'] },
  science_sim: { activity: 'science', fields: ['topic'] },
} as const;
const names = ['Conversation', 'Comics', 'Coloring', 'Science'] as const;
export interface PlayView {
  viewId: string;
  ageBand: AgeBand;
  preset: string;
  expiresAtMs: number;
  version: number;
}
interface Job {
  id: string;
  state: string;
  result?: Record<string, unknown>;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Cancelled', 'AbortError'));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function privateArtwork(result: Record<string, unknown>) {
  if (!Array.isArray(result.panels)) return result;
  return {
    ...result,
    panels: result.panels.map((panel: unknown) => {
      if (!panel || typeof panel !== 'object') return panel;
      const image = 'imageUrl' in panel ? panel.imageUrl : null;
      return {
        ...panel,
        imageUrl:
          typeof image === 'string' && /^\/api\/v1\/play\/assets\/[a-fA-F0-9-]{36}$/.test(image)
            ? image
            : null,
      };
    }),
  };
}

export function PlayActivities({ view, onAccessLost }: { view: PlayView; onAccessLost: () => void }) {
  const [tab, setTab] = useState<number>(0);
  const running = useRef(new Set<AbortController>());
  const accessLost = useRef(onAccessLost);
  accessLost.current = onAccessLost;
  useEffect(
    () => () => {
      for (const request of running.current) request.abort();
    },
    [],
  );
  const transport = useCallback<PlayToolTransport>(
    async (tool, input) => {
      const activity = activities[tool as keyof typeof activities];
      if (!activity) throw new Error('Activity unavailable');
      const request = new AbortController();
      running.current.add(request);
      let jobId: string | undefined;
      let finished = false;
      try {
        if (!navigator.onLine || document.visibilityState === 'hidden')
          throw new Error('Activity unavailable');
        // Send only the activity contract. Widget identity, age, parent metadata
        // and session selectors have no place in a first-party job payload.
        const body = Object.fromEntries(
          activity.fields.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]),
        );
        let job = await api<Job>('/play/jobs', {
          method: 'POST',
          body: { activity: activity.activity, input: body },
          idempotencyKey: crypto.randomUUID(),
          signal: request.signal,
          viewId: view.viewId,
        });
        if (!/^[a-fA-F0-9-]{36}$/.test(job.id)) throw new Error('Activity unavailable');
        jobId = job.id;
        const deadline = performance.now() + 90000;
        while (job.state === 'queued' || job.state === 'running') {
          if (performance.now() >= deadline) throw new Error('Activity timed out');
          await pause(400, request.signal);
          job = await api<Job>('/play/jobs/' + jobId, { signal: request.signal });
        }
        finished = true;
        if (job.state !== 'completed' || !job.result) throw new Error('Activity unavailable');
        // A response already in transit can arrive after the browser switches
        // players. Revalidate before rendering even when its job completed.
        const current = await api<PlayView>('/play/session', { signal: request.signal });
        request.signal.throwIfAborted();
        if (current.viewId !== view.viewId || document.hidden) throw new ApiError('access_revoked', 403);
        return { structuredContent: activity.activity === 'story' ? privateArtwork(job.result) : job.result };
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 412, 503].includes(error.status)) accessLost.current();
        throw new Error('Activity unavailable');
      } finally {
        running.current.delete(request);
        if (jobId && !finished && navigator.onLine) {
          void api('/play/jobs/' + jobId + '/cancel', { method: 'POST', body: {} }).catch(() => undefined);
        }
      }
    },
    [view.viewId],
  );
  const sessionContext = { ...defaultSessionContext, ageBand: view.ageBand };
  return (
    <ActivityTransport.Provider value={transport}>
      <nav aria-label="Activities" role="tablist">
        {names.map((name, index) => (
          <button
            type="button"
            role="tab"
            aria-selected={index === tab}
            aria-controls={'studio-' + index}
            id={'studio-tab-' + index}
            key={name}
            tabIndex={index === tab ? 0 : -1}
            onClick={() => setTab(index)}
            onKeyDown={(event) => {
              const next =
                event.key === 'ArrowRight'
                  ? (index + 1) % names.length
                  : event.key === 'ArrowLeft'
                    ? (index + names.length - 1) % names.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? names.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              setTab(next);
              document.getElementById('studio-tab-' + next)?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </nav>
      {[
        <VoiceBar key="voice" active={tab === 0} sessionContext={sessionContext} />,
        <ComicBoard key="comic" active={tab === 1} sessionContext={sessionContext} />,
        <ColoringBook key="coloring" sessionContext={sessionContext} />,
        <ScienceLab key="science" sessionContext={sessionContext} />,
      ].map((activity, index) => (
        <section
          role="tabpanel"
          aria-labelledby={'studio-tab-' + index}
          id={'studio-' + index}
          key={names[index]}
          hidden={tab !== index}
        >
          <ActivityErrorBoundary activity={names[index]!}>{activity}</ActivityErrorBoundary>
        </section>
      ))}
    </ActivityTransport.Provider>
  );
}
