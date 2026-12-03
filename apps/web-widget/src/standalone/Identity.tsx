import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

type Action = { action: string; parts: readonly unknown[] };
type RecoveryState = {
  state:
    | 'none'
    | 'pending'
    | 'restricted'
    | 'cooling'
    | 'login_required'
    | 'needs_private_review'
    | 'sign_in_to_finish';
  until?: number;
};
type AccountStatus = { pendingContact: boolean; pendingFactor: boolean };

function goToProvider(raw: string) {
  const url = new URL(raw);
  const local =
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    throw new Error('provider_unavailable');
  window.dispatchEvent(new Event('kidbot-identity-redirect'));
  window.location.assign(url.href);
}
function displayError(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  if (code === 'rate_limited') return 'Please wait a few minutes before trying again.';
  if (code === 'authentication_required' || code === 'session_expired')
    return 'Your sign-in has expired. Sign in again.';
  if (code === 'reauthentication_required')
    return 'Verify your passkey again to confirm this change.';
  if (code === 'principal_not_allowed')
    return 'We could not verify that request. Check your codes or start again.';
  if (code === 'verification_unavailable')
    return 'The verification service is unavailable. Try again later.';
  return 'Kidbot could not confirm the change. Check your connection and try again.';
}
function useAction() {
  const pending = useRef<AbortController>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const clear = () => {
      pending.current?.abort();
      pending.current = undefined;
      setBusy(false);
      setError('');
    };
    const hidden = () => {
      if (document.hidden) clear();
    };
    window.addEventListener('pagehide', clear);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      pending.current?.abort();
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  const run = async (job: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError('');
    try {
      await job(request.signal);
    } catch (e) {
      if (!request.signal.aborted) setError(displayError(e));
    } finally {
      if (pending.current === request) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  };
  return { busy, error, run };
}
function Feedback({ busy, error }: { busy: boolean; error: string }) {
  return (
    <>
      {busy && <p role="status">Checking with Kidbot…</p>}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function ParentRecovery({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState<RecoveryState>({ state: 'none' });
  const [address, setAddress] = useState(''),
    [saved, setSaved] = useState(''),
    [challenge, setChallenge] = useState('');
  const { busy, error, run } = useAction();
  useEffect(() => {
    const r = new AbortController();
    api<RecoveryState>('/parent/recovery/status', { signal: r.signal })
      .then((s) => {
        if (!r.signal.aborted) setState(s);
      })
      .catch(() => {});
    return () => r.abort();
  }, []);
  const finish = () =>
    run(async (signal) => {
      const next = await api<RecoveryState>('/parent/recovery/finish', { body: {}, signal });
      if (!signal.aborted) setState(next);
    });
  return (
    <section aria-labelledby="account-recovery-title">
      <h2 id="account-recovery-title">Recover your parent account</h2>
      {state.state === 'none' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async (signal) => {
              await api('/parent/recovery/start', { body: { email: address }, signal });
              if (!signal.aborted) {
                setAddress('');
                setState({ state: 'pending' });
              }
            });
          }}
        >
          <label>
            Verified parent email
            <input
              type="email"
              required
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </label>
          <button disabled={busy}>Request an email code</button>
        </form>
      )}
      {state.state === 'pending' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async (signal) => {
              await api('/parent/recovery/confirm', {
                body: { savedCode: saved, emailCode: challenge },
                signal,
              });
              if (!signal.aborted) {
                setSaved('');
                setChallenge('');
                setState({ state: 'restricted' });
              }
            });
          }}
        >
          <p>Use your saved recovery code and the code sent to your previously verified email.</p>
          <label>
            Saved recovery code
            <input
              type="password"
              autoComplete="off"
              required
              value={saved}
              onChange={(e) => setSaved(e.target.value)}
            />
          </label>
          <label>
            Email code
            <input
              inputMode="numeric"
              pattern="[0-9]{8}"
              maxLength={8}
              required
              autoComplete="one-time-code"
              value={challenge}
              onChange={(e) => setChallenge(e.target.value)}
            />
          </label>
          <button disabled={busy}>Verify both codes</button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setSaved('');
              setChallenge('');
              setState({ state: 'none' });
            }}
          >
            Start again
          </button>
        </form>
      )}
      {state.state === 'restricted' && (
        <>
          <p>
            Device access is suspended. Verify a replacement factor with your identity provider.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void run(async (signal) => {
                const { managementUrl } = await api<{ managementUrl: string }>(
                  '/parent/recovery/enroll',
                  {
                    body: {},
                    signal,
                  },
                );
                if (!signal.aborted) goToProvider(managementUrl);
              })
            }
          >
            Enroll a replacement factor
          </button>
          <button disabled={busy} onClick={() => void finish()}>
            Check replacement status
          </button>
        </>
      )}
      {state.state === 'cooling' && (
        <>
          <p role="status">
            Your security waiting period ends {new Date(state.until!).toLocaleString()}.
          </p>
          <button disabled={busy} onClick={() => void finish()}>
            Check recovery status
          </button>
        </>
      )}
      {state.state === 'login_required' && (
        <p role="status">
          Recovery is complete. Sign in again and activate the devices you want to use.
        </p>
      )}
      {state.state === 'sign_in_to_finish' && (
        <p role="status">
          The waiting period is over. Sign in with your replacement passkey to finish recovery.
        </p>
      )}
      {state.state === 'needs_private_review' && (
        <p role="status">
          The passkey replacement window has closed. Your account needs private recovery review.
        </p>
      )}
      <Feedback busy={busy} error={error} />
      <button disabled={busy} onClick={onClose}>
        Return to sign in
      </button>
    </section>
  );
}

export function ParentAuthentication({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [recovery, setRecovery] = useState(false);
  const [shared, setShared] = useState(true);
  const { busy, error, run } = useAction();
  if (recovery) return <ParentRecovery onClose={() => setRecovery(false)} />;
  return (
    <section aria-labelledby="parent-sign-in-title">
      <h1 id="parent-sign-in-title">Parent sign in</h1>
      <p>Use your passkey to manage consent, profiles and devices.</p>
      <label>
        <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />{' '}
        This device is shared with a child
      </label>
      <button
        disabled={busy}
        onClick={() =>
          void run(async (signal) => {
            const { authorizationUrl } = await api<{ authorizationUrl: string }>('/parent/login', {
              body: { sharedDevice: shared },
              signal,
            });
            if (!signal.aborted) goToProvider(authorizationUrl);
          })
        }
      >
        Create an account or sign in
      </button>
      <button disabled={busy} onClick={() => setRecovery(true)}>
        Recover my account
      </button>
      {error && (
        <button
          disabled={busy}
          onClick={() =>
            void run(async (signal) => {
              await api('/parent/me', { signal });
              if (!signal.aborted) onAuthenticated();
            })
          }
        >
          Check sign-in status
        </button>
      )}
      <Feedback busy={busy} error={error} />
    </section>
  );
}

export function ParentAccountSettings({
  onLogout,
  pendingAction,
}: {
  onLogout: () => void;
  pendingAction?: Action | null;
}) {
  const [status, setStatus] = useState<AccountStatus>({
    pendingContact: false,
    pendingFactor: false,
  });
  const [address, setAddress] = useState(''),
    [challenge, setChallenge] = useState(''),
    [saved, setSaved] = useState('');
  const [message, setMessage] = useState(''),
    [completed, setCompleted] = useState<Action | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => {
    const r = new AbortController();
    api<AccountStatus>('/parent/manage/status', { signal: r.signal })
      .then((s) => {
        if (!r.signal.aborted) setStatus(s);
      })
      .catch(() => {
        if (!r.signal.aborted)
          setMessage('Account changes could not be checked. Reopen settings to retry.');
      });
    const clear = () => {
      setSaved('');
      setChallenge('');
      setAddress('');
      setMessage('');
    };
    const hidden = () => {
      if (document.hidden) clear();
    };
    window.addEventListener('pagehide', clear);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      r.abort();
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  const step = (action: string, parts: readonly unknown[]) =>
    run(async (signal) => {
      const { authorizationUrl } = await api<{ authorizationUrl: string }>('/parent/step-up', {
        body: { action, parts },
        signal,
      });
      if (!signal.aborted) goToProvider(authorizationUrl);
    });
  const intent = completed === pendingAction ? null : pendingAction;
  const confirm = () =>
    run(async (signal) => {
      if (!intent) return;
      if (intent.action === 'identity.recovery-code') {
        const { savedCode } = await api<{ savedCode: string }>('/parent/recovery-codes', {
          body: {},
          signal,
        });
        if (!signal.aborted) setSaved(savedCode);
      } else if (intent.action === 'identity.email-change') {
        await api('/parent/email-change', { body: { email: intent.parts[0] }, signal });
        if (!signal.aborted) setStatus((s) => ({ ...s, pendingContact: true }));
      } else if (intent.action === 'identity.factor') {
        const { managementUrl } = await api<{ managementUrl: string }>('/parent/factors', {
          body: { operation: intent.parts[0] },
          signal,
        });
        if (!signal.aborted) goToProvider(managementUrl);
      }
      if (!signal.aborted) setCompleted(intent);
    });
  return (
    <section aria-labelledby="account-settings-title">
      <h2 id="account-settings-title">Account security</h2>
      {intent?.action.startsWith('identity.') && (
        <div>
          {intent.action === 'identity.email-change' && (
            <p>Verify the new address {String(intent.parts[0])}.</p>
          )}
          <button disabled={busy} onClick={() => void confirm()}>
            {intent.action === 'identity.recovery-code'
              ? 'Confirm new recovery code'
              : intent.action === 'identity.email-change'
                ? 'Send verification code'
                : 'Continue to ' + String(intent.parts[0]) + ' a factor'}
          </button>
        </div>
      )}
      <h3>Recovery code</h3>
      {saved ? (
        <>
          <p>Save this code privately. It is shown once.</p>
          <output>{saved}</output>
          <button onClick={() => setSaved('')}>Hide recovery code</button>
        </>
      ) : (
        <button disabled={busy} onClick={() => void step('identity.recovery-code', [])}>
          Create a replacement recovery code
        </button>
      )}
      <h3>Verified email</h3>
      {status.pendingContact ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async (signal) => {
              await api('/parent/email-change/confirm', { body: { emailCode: challenge }, signal });
              if (!signal.aborted) {
                setChallenge('');
                setStatus((s) => ({ ...s, pendingContact: false }));
                setMessage('Your verified email was updated.');
              }
            });
          }}
        >
          <label>
            Code sent to your new address
            <input
              required
              inputMode="numeric"
              pattern="[0-9]{8}"
              maxLength={8}
              value={challenge}
              autoComplete="one-time-code"
              onChange={(e) => setChallenge(e.target.value)}
            />
          </label>
          <button disabled={busy}>Verify new address</button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void step('identity.email-change', [address.trim().toLowerCase()]);
          }}
        >
          <label>
            New parent email
            <input
              required
              type="email"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </label>
          <button disabled={busy}>Change email with passkey</button>
        </form>
      )}
      <h3>Sign-in factors</h3>
      {status.pendingFactor ? (
        <button
          disabled={busy}
          onClick={() =>
            void run(async (signal) => {
              await api('/parent/factors/confirm', { body: {}, signal });
              if (!signal.aborted) {
                setStatus((s) => ({ ...s, pendingFactor: false }));
                setMessage('Your sign-in factors were updated.');
              }
            })
          }
        >
          Check factor change
        </button>
      ) : (
        <>
          <button disabled={busy} onClick={() => void step('identity.factor', ['add'])}>
            Add a sign-in factor
          </button>
          <button disabled={busy} onClick={() => void step('identity.factor', ['remove'])}>
            Remove a sign-in factor
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
      <Feedback busy={busy} error={error} />
      <button
        disabled={busy}
        onClick={() =>
          void run(async (signal) => {
            await api('/parent/logout', { body: {}, signal });
            if (!signal.aborted) onLogout();
          })
        }
      >
        Sign out of parent settings
      </button>
    </section>
  );
}
