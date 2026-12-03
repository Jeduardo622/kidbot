import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import QRCode from 'qrcode';
import { ColoringBook } from '../components/ColoringBook.js';
import { api, ApiError } from './api.js';
import { PlayActivities, type PlayView } from './PlayActivities.js';
import './play.css';

interface PairingStatus {
  state: 'pending' | 'awaiting_confirmation';
  version: number;
  expiresAtMs: number;
  retryAfterSeconds: number;
  phrase?: string;
  preset?: string;
}
type Screen =
  | { kind: 'checking' | 'offline' | 'locked' | 'error' }
  | { kind: 'pair'; code?: string; expiresAtMs: number; review?: PairingStatus }
  | { kind: 'ready'; view: PlayView };
const presets: Record<string, string> = {
  blue_fox: 'Blue Fox',
  green_turtle: 'Green Turtle',
  gold_owl: 'Gold Owl',
};
const isAccessError = (e: unknown) => e instanceof ApiError && (e.status === 401 || e.status === 403);

function StaticPairingQr({ url }: { url: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (canvas.current)
      void QRCode.toCanvas(canvas.current, url, { width: 168, margin: 4, errorCorrectionLevel: 'M' }).catch(
        () => undefined,
      );
  }, [url]);
  return <canvas ref={canvas} role="img" aria-label="QR code for the grown-up setup page" />;
}

export function Play({ parentOrigin }: { parentOrigin: string }) {
  const parentUrl = new URL('/activate', parentOrigin).href;
  const [screen, setScreen] = useState<Screen>({ kind: 'checking' });
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [signout, setSignout] = useState(false);
  const [copied, setCopied] = useState(false);
  const [platform, setPlatform] = useState('other');
  const active = useRef<AbortController | null>(null);
  const snapshot = useRef(screen);
  snapshot.current = screen;
  const channel = useRef<BroadcastChannel | null>(null);
  const confirmKey = useRef<string | null>(null);
  const renewal = useRef<{ version: number; key: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const invalidate = useCallback(() => {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    return request;
  }, []);
  const show = useCallback((value: Screen, notice = '') => {
    setScreen(value);
    setMessage(notice);
    setSignout(false);
    setBusy(false);
  }, []);
  const inspect = useCallback(
    async (preserveSetup = true) => {
      const request = invalidate();
      const signal = request.signal;
      if (!navigator.onLine) {
        show({ kind: 'offline' });
        return;
      }
      if (document.visibilityState === 'hidden') return;
      const current = snapshot.current;
      try {
        const read = () => api<PlayView>('/play/session', { signal });
        let view: PlayView;
        try {
          view = await read();
        } catch (error) {
          if (!isAccessError(error)) throw error;
          if (current.kind === 'ready') show({ kind: 'checking' });
          const rotate = async () => {
            try {
              return await read();
            } catch (recheck) {
              if (!isAccessError(recheck)) throw recheck;
            }
            const { version } = await api<{ version: number }>('/play/renewal', { signal });
            if (renewal.current?.version !== version) renewal.current = { version, key: crypto.randomUUID() };
            await api('/play/session/renew', {
              body: { expectedVersion: version },
              idempotencyKey: renewal.current.key,
              signal,
            });
            renewal.current = null;
            return read();
          };
          // The browser lock spans the status re-read and rotation. Tabs which
          // wake together observe the newly issued session before rotating again.
          view = navigator.locks
            ? await navigator.locks.request('kidbot-session-renewal', { signal }, rotate)
            : await rotate();
        }
        if (!signal.aborted) show({ kind: 'ready', view });
      } catch (error) {
        if (signal.aborted) return;
        if (!navigator.onLine) {
          show({ kind: 'offline' });
          return;
        }
        if (isAccessError(error)) {
          if (current.kind === 'pair' && preserveSetup && current.expiresAtMs > Date.now()) {
            show(current);
            return;
          }
          try {
            const review = await api<PairingStatus>('/activation/status', { body: {}, signal });
            if (!signal.aborted) show({ kind: 'pair', expiresAtMs: review.expiresAtMs, review });
          } catch (statusError) {
            if (signal.aborted) return;
            if (statusError instanceof ApiError && statusError.status === 429) {
              show({ kind: 'pair', expiresAtMs: Date.now() + 300000 }, 'Checking with your grown-up.');
            } else if (statusError instanceof ApiError && statusError.status === 503) {
              show({ kind: 'error' }, 'Kidbot can’t check setup right now. Try again in a little while.');
            } else
              show(
                { kind: 'locked' },
                current.kind === 'ready' ? 'Ask your grown-up to set up Kidbot again.' : '',
              );
          }
        } else show({ kind: 'error' }, 'Kidbot can’t check access right now. Reconnect and try again.');
      }
    },
    [invalidate, show],
  );

  useEffect(() => {
    void inspect();
    const clearView = () => {
      active.current?.abort();
      // Remove sensitive DOM before a history snapshot or other app can show it.
      const previous = snapshot.current;
      if (previous.kind === 'pair')
        flushSync(() => show({ kind: 'pair', code: previous.code, expiresAtMs: previous.expiresAtMs }));
      else flushSync(() => show({ kind: 'checking' }));
    };
    const offline = () => {
      active.current?.abort();
      flushSync(() => show({ kind: 'offline' }));
    };
    const visible = () => {
      if (document.visibilityState === 'hidden') clearView();
      else void inspect();
    };
    const recheck = () => void inspect();
    window.addEventListener('pagehide', clearView);
    window.addEventListener('pageshow', recheck);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('offline', offline);
    window.addEventListener('online', recheck);
    if ('BroadcastChannel' in window) {
      channel.current = new BroadcastChannel('kidbot-device-changed');
      channel.current.onmessage = () => {
        clearView();
        void inspect(false);
      };
    }
    return () => {
      active.current?.abort();
      channel.current?.close();
      window.removeEventListener('pagehide', clearView);
      window.removeEventListener('pageshow', recheck);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', recheck);
    };
  }, [inspect, show]);
  useEffect(() => {
    if (screen.kind === 'ready' && !busy && !signout) {
      const timer = window.setInterval(() => {
        if (!document.hidden && navigator.onLine) void inspect();
      }, 10000);
      return () => window.clearInterval(timer);
    }
  }, [screen.kind, busy, signout, inspect]);
  useEffect(() => {
    if (screen.kind !== 'pair' || busy) return;
    let stopped = false;
    let pollTimer: number;
    const controller = new AbortController();
    const expiresAt = screen.expiresAtMs;
    const stopExpired = () => {
      stopped = true;
      controller.abort();
      show({ kind: 'locked' }, 'That setup code expired. Ask for a new code.');
    };
    const expiryTimer = window.setTimeout(stopExpired, Math.max(0, expiresAt - Date.now()));
    const schedule = (seconds: number) => {
      pollTimer = window.setTimeout(() => void poll(), seconds * 1000);
    };
    const poll = async () => {
      if (stopped) return;
      if (document.hidden || !navigator.onLine) {
        schedule(5);
        return;
      }
      try {
        const review = await api<PairingStatus>('/activation/status', {
          body: {},
          signal: controller.signal,
        });
        if (stopped) return;
        if (document.hidden) {
          schedule(5);
          return;
        }
        setScreen((prior) =>
          prior.kind === 'pair' ? { ...prior, review, expiresAtMs: review.expiresAtMs } : prior,
        );
        setMessage('');
        schedule(Math.max(5, review.retryAfterSeconds));
      } catch (error) {
        if (stopped) return;
        if (error instanceof ApiError && error.status === 429) {
          schedule(Math.max(5, error.retryAfter ?? 10));
          return;
        }
        if (error instanceof ApiError && [403, 409, 410].includes(error.status)) {
          show({ kind: 'locked' }, 'That setup has ended. Ask your grown-up for a new code.');
        } else {
          setMessage('Kidbot can’t check setup yet. We’ll try again.');
          schedule(15);
        }
      }
    };
    schedule(5);
    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(pollTimer);
      window.clearTimeout(expiryTimer);
    };
  }, [screen.kind, screen.kind === 'pair' ? screen.expiresAtMs : 0, busy, show]);
  useEffect(() => {
    if (screen.kind !== 'checking') heading.current?.focus();
  }, [screen.kind]);

  async function start() {
    const request = invalidate();
    setBusy(true);
    setMessage('');
    setCopied(false);
    confirmKey.current = null;
    try {
      // An explicit reset clears a previous expired or revoked device cookie.
      if (screen.kind === 'locked') await api('/play/logout', { body: {}, signal: request.signal });
      await api('/activation/start-challenge', { body: {}, signal: request.signal });
      const setup = await api<{ code: string; expiresAtMs: number }>('/activations', {
        body: { platform },
        signal: request.signal,
      });
      if (!request.signal.aborted) show({ kind: 'pair', ...setup });
    } catch (error) {
      if (!request.signal.aborted)
        show(
          { kind: 'locked' },
          error instanceof ApiError && error.status === 429
            ? 'Too many setup tries. Ask your grown-up to try again later.'
            : 'Kidbot can’t start setup right now. Try again.',
        );
    }
  }
  async function confirm(review: PairingStatus) {
    const request = invalidate();
    setBusy(true);
    setMessage('');
    confirmKey.current ??= crypto.randomUUID();
    try {
      await api('/activation/confirm', {
        body: { expectedVersion: review.version },
        idempotencyKey: confirmKey.current,
        signal: request.signal,
      });
      channel.current?.postMessage(null);
      confirmKey.current = null;
      if (!request.signal.aborted) await inspect(false);
    } catch {
      if (!request.signal.aborted) {
        setMessage('Confirmation was interrupted. Try confirming again.');
        setBusy(false);
      }
    }
  }
  async function leave(setup = false) {
    const request = invalidate();
    setBusy(true);
    setMessage('');
    try {
      await api(setup ? '/activation/cancel' : '/play/logout', { body: {}, signal: request.signal });
      channel.current?.postMessage(null);
      if (!request.signal.aborted)
        show({ kind: 'locked' }, setup ? 'Setup cancelled.' : 'This device is signed out.');
    } catch {
      if (!request.signal.aborted) {
        setMessage('Kidbot couldn’t finish. Please try again.');
        setBusy(false);
      }
    }
  }
  const review = screen.kind === 'pair' ? screen.review : undefined;
  const title =
    screen.kind === 'ready'
      ? 'Play with Kidbot'
      : screen.kind === 'offline'
        ? 'Offline coloring'
        : screen.kind === 'checking'
          ? 'Checking this device'
          : screen.kind === 'error'
            ? 'Try again soon'
            : 'Set up this device';
  return (
    <main className="first-party-play">
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {message && <p role="status">{message}</p>}
      {screen.kind === 'checking' && <p role="status">One moment while Kidbot checks your player.</p>}
      {screen.kind === 'offline' && (
        <>
          <p>Pick a starter page. Your offline drawing stays on this screen.</p>
          <ColoringBook staticOnly />
        </>
      )}
      {screen.kind === 'locked' && (
        <>
          <p>Ask a grown-up to activate Kidbot for you.</p>
          <label htmlFor="setup-device-kind">Device type</label>
          <select
            id="setup-device-kind"
            disabled={busy}
            value={platform}
            onChange={(event) => setPlatform(event.target.value)}
          >
            <option value="other">Other device</option>
            <option value="computer">Computer</option>
            <option value="tablet">Tablet</option>
            <option value="phone">Phone</option>
          </select>
          <button type="button" disabled={busy} onClick={() => void start()}>
            Get a setup code
          </button>
        </>
      )}
      {screen.kind === 'error' && (
        <button type="button" onClick={() => void inspect()}>
          Check again
        </button>
      )}
      {screen.kind === 'pair' && (
        <>
          {review?.state === 'awaiting_confirmation' ? (
            <>
              <h2>Check this player and device</h2>
              <p>
                Grown-up, compare both screens. The matching phrase is <strong>{review.phrase}</strong>.
              </p>
              <p>
                Activate this device for <strong>{presets[review.preset ?? ''] ?? 'this player'}</strong>?
              </p>
              <button type="button" disabled={busy} onClick={() => void confirm(review)}>
                Confirm on this device
              </button>
              <button type="button" disabled={busy} onClick={() => void leave(true)}>
                Wrong device or player
              </button>
            </>
          ) : (
            <>
              <p>Grown-up, open the setup page and enter the code shown here.</p>
              <a href={parentUrl} rel="noreferrer">
                {parentUrl}
              </a>
              <StaticPairingQr url={parentUrl} />
              {screen.code ? (
                <>
                  <p className="setup-code" aria-label={'Setup code ' + screen.code.split('').join(' ')}>
                    <strong>{screen.code}</strong>
                  </p>
                  {navigator.clipboard && (
                    <button
                      type="button"
                      onClick={() =>
                        void navigator.clipboard.writeText(screen.code!).then(
                          () => setCopied(true),
                          () => setMessage('Read the setup code from this screen.'),
                        )
                      }
                    >
                      {copied ? 'Copied' : 'Copy code'}
                    </button>
                  )}
                </>
              ) : (
                <button type="button" disabled={busy} onClick={() => void start()}>
                  Show a new code
                </button>
              )}
              <p>
                Code expires at{' '}
                {new Date(screen.expiresAtMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.
              </p>
              <button type="button" disabled={busy} onClick={() => void leave(true)}>
                Cancel setup
              </button>
            </>
          )}
        </>
      )}
      {screen.kind === 'ready' && (
        <>
          <p>
            Playing as <strong>{presets[screen.view.preset] ?? 'your player'}</strong>
          </p>
          {signout ? (
            <section aria-label="Sign out confirmation">
              <p>A grown-up will need to activate this device again.</p>
              <button type="button" disabled={busy} onClick={() => void leave()}>
                Sign out this device
              </button>
              <button type="button" disabled={busy} onClick={() => setSignout(false)}>
                Keep playing
              </button>
            </section>
          ) : (
            <button type="button" onClick={() => setSignout(true)}>
              Sign out
            </button>
          )}
          <PlayActivities
            key={screen.view.viewId}
            view={screen.view}
            onAccessLost={() => {
              show({ kind: 'checking' });
              void inspect(false);
            }}
          />
        </>
      )}
      {screen.kind !== 'offline' && (
        <a href={new URL('/parent', parentOrigin).href} rel="noreferrer">
          Grown-up settings
        </a>
      )}
    </main>
  );
}
