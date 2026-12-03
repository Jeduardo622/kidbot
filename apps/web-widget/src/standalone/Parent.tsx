import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, ApiError } from './api.js';
import { ParentAuthentication, ParentAccountSettings } from './Identity.js';
import { ParentPrivacy } from './Privacy.js';
import {
  ConsentForm,
  Devices,
  Players,
  display,
  intentCommand,
  type Intent,
  type Setup,
  type Device,
  type Part,
} from './FamilySetup.js';

interface Me {
  sharedDevice: boolean;
  version: number;
  remainingMs: number;
}
interface Dashboard {
  me: Me;
  setup: Setup;
  devices: Device[];
  action: Intent | null;
}
const tabs = ['Consent', 'Players', 'Devices', 'Privacy', 'Account'] as const;
type Tab = (typeof tabs)[number];

function explanation(err: unknown) {
  if (err instanceof ApiError) {
    const messages: Record<string, string> = {
      version_conflict: 'These settings have changed. Refresh and review them again.',
      activation_unavailable: 'That code is unavailable. Check the device or request a new code.',
      consent_required: 'Current verified consent is required.',
      rate_limited: 'Please wait before trying again.',
      receipt_conflict: 'Verification requires review.',
      verification_pending: 'A verification request is already pending.',
      reauthentication_required: 'Your confirmation expired. Choose the action again.',
      session_expired: 'Sign in again to continue.',
    };
    return messages[err.code] ?? 'Family settings are unavailable. Please retry.';
  }
  return 'Connection interrupted. Reconnect and retry.';
}

export function Parent({ playOrigin }: { playOrigin: string }) {
  const [data, setData] = useState<Dashboard | null>(null),
    [tab, setTab] = useState<Tab>('Consent'),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState(''),
    [handoff, setHandoff] = useState('');
  const navigation = useRef(false),
    shared = useRef(false),
    epoch = useRef(0),
    active = useRef<AbortController | null>(null),
    retryKey = useRef<string>(''),
    working = useRef(false),
    expiry = useRef<number>(),
    channel = useRef<BroadcastChannel | null>(null);
  const lock = useCallback(() => {
    window.clearTimeout(expiry.current);
    epoch.current++;
    active.current?.abort();
    setData(null);
    setStatus('');
    setBusy(false);
    working.current = false;
    shared.current = false;
    setHandoff('');
  }, []);
  const refresh = useCallback(
    async (freshEntry = false) => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      const v = ++epoch.current;
      const started = performance.now();
      try {
        if (freshEntry) await api('/parent/enter', { body: {}, signal: controller.signal });
        const me = await api<Me>('/parent/me', { signal: controller.signal });
        const [setup, { devices }, action] = await Promise.all([
          api<Setup>('/parent/setup', { signal: controller.signal }),
          api<{ devices: Device[] }>('/parent/devices', { signal: controller.signal }),
          api<Intent | null>('/parent/action', { signal: controller.signal }),
        ]);
        if (v !== epoch.current || document.hidden) return;
        const remaining = me.remainingMs - (performance.now() - started);
        if (!Number.isFinite(remaining) || remaining <= 0) {
          lock();
          return;
        }
        window.clearTimeout(expiry.current);
        expiry.current = window.setTimeout(lock, remaining);
        shared.current = me.sharedDevice;
        retryKey.current = crypto.randomUUID();
        setData({ me, setup, devices, action });
        if (action?.action.startsWith('identity.')) setTab('Account');
        else if (action?.action.startsWith('privacy.')) setTab('Privacy');
        else if (location.pathname === '/activate') setTab('Devices');
      } catch (err) {
        if (v !== epoch.current) return;
        lock();
        if (!(err instanceof ApiError && err.status === 401)) setStatus(explanation(err));
      }
    },
    [lock],
  );
  useEffect(() => {
    void refresh(true);
    const hide = () => {
      const revoke = shared.current && !navigation.current;
      flushSync(lock);
      if (revoke)
        void fetch('/api/v1/parent/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          credentials: 'same-origin',
          keepalive: true,
        }).catch(() => {});
    };
    const show = () => {
      navigation.current = false;
      void refresh(true);
    };
    const visibility = () => {
      if (document.hidden) hide();
      else show();
    };
    const redirect = () => {
      navigation.current = true;
    };
    if (typeof BroadcastChannel === 'function') {
      channel.current = new BroadcastChannel('kidbot-parent-session');
      channel.current.onmessage = (e) => {
        if (e.data === 'locked') lock();
      };
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) show();
    };
    window.addEventListener('kidbot-identity-redirect', redirect);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('offline', hide);
    return () => {
      window.clearTimeout(expiry.current);
      channel.current?.close();
      channel.current = null;
      active.current?.abort();
      epoch.current++;
      window.removeEventListener('kidbot-identity-redirect', redirect);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('offline', hide);
    };
  }, [refresh, lock]);
  const endParentSession = () => {
    channel.current?.postMessage('locked');
    lock();
  };
  const perform = async (work: () => Promise<void>) => {
    if (working.current) return;
    const generation = epoch.current;
    working.current = true;
    setBusy(true);
    setStatus('');
    try {
      await work();
    } catch (err) {
      if (generation === epoch.current) {
        if (err instanceof ApiError && err.status === 401) lock();
        setStatus(explanation(err));
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const stepUp = async (action: string, parts: Part[]) => {
    const reply = await api<{ authorizationUrl: string }>('/parent/step-up', {
      body: { action, parts },
    });
    window.dispatchEvent(new Event('kidbot-identity-redirect'));
    location.assign(reply.authorizationUrl);
  };
  const command = data?.action && intentCommand(data.action);
  if (!data)
    return (
      <main className="family-page">
        <header>
          <span className="brand">Kidbot</span>
          <h1>Family settings</h1>
        </header>
        {handoff && (
          <section>
            <h2>Confirm on the play device</h2>
            <strong>{handoff}</strong>
            <p>Compare the matching phrase and confirm on that device.</p>
            <a href={playOrigin + '/play'}>Open play</a>
          </section>
        )}
        <ParentAuthentication onAuthenticated={() => void refresh()} />
        <button
          onClick={() =>
            void perform(async () => {
              const report = await api<{
                state: string;
                steps: { component: string; state: string }[];
              }>('/parent/deletion-status');
              setStatus(
                [
                  display(report.state),
                  ...report.steps.map((s) => display(s.component) + ' · ' + display(s.state)),
                ].join('. '),
              );
            })
          }
        >
          Check deletion progress
        </button>
        {status && <p role="status">{status}</p>}
      </main>
    );
  return (
    <main className="family-page">
      <header>
        <span className="brand">Kidbot</span>
        <h1>Family settings</h1>
        <button
          onClick={() =>
            void perform(async () => {
              await api('/parent/logout', { body: {} });
              endParentSession();
            })
          }
        >
          Sign out
        </button>
      </header>
      <nav aria-label="Family settings">
        {tabs.map((t) => (
          <button key={t} aria-current={t === tab ? 'page' : undefined} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      <div aria-live="polite" role="status">
        {busy ? 'Working…' : status}
      </div>
      <fieldset disabled={busy} className="panel">
        {command && data.action ? (
          <section>
            <h2>Review and confirm</h2>
            <p>{command.summary}</p>
            {data.action.action === 'device.activate' && (
              <p>
                Player:{' '}
                {display(
                  data.setup.children.find((c) => c.id === data.action?.parts[2])?.preset ??
                    'Player',
                )}
              </p>
            )}
            <button
              onClick={() =>
                void perform(async () => {
                  const reply = await api<{ phrase?: string } | undefined>(command.path, {
                    body: command.body,
                    method: command.method ?? 'POST',
                    idempotencyKey: retryKey.current,
                  });
                  if (data.action?.action === 'device.activate') {
                    endParentSession();
                    setHandoff(reply?.phrase ?? '');
                    return;
                  }
                  setTab(data.action?.action === 'consent.start' ? 'Consent' : 'Players');
                  await refresh();
                })
              }
            >
              {command.label}
            </button>
            <button
              onClick={() =>
                void perform(async () => {
                  await api('/parent/logout', { body: {} });
                  endParentSession();
                })
              }
            >
              Cancel and sign out
            </button>
          </section>
        ) : (
          <>
            {tab === 'Consent' && (
              <ConsentForm setup={data.setup} stepUp={stepUp} perform={perform} refresh={refresh} />
            )}
            {tab === 'Players' && (
              <Players setup={data.setup} stepUp={stepUp} perform={perform} refresh={refresh} />
            )}
            {tab === 'Devices' && (
              <Devices
                setup={data.setup}
                devices={data.devices}
                accountVersion={data.me.version}
                stepUp={stepUp}
                perform={perform}
                refresh={refresh}
              />
            )}
            {tab === 'Privacy' && (
              <ParentPrivacy
                players={data.setup.children}
                version={data.me.version}
                pendingAction={data.action}
                stepUp={stepUp}
                onChanged={() => void refresh()}
              />
            )}
            {tab === 'Account' && (
              <ParentAccountSettings pendingAction={data.action} onLogout={endParentSession} />
            )}
          </>
        )}
      </fieldset>
    </main>
  );
}
