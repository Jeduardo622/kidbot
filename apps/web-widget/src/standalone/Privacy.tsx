import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';

type Part = string | number | boolean | null;
type Action = { action: string; parts: Part[] };
interface Props {
  players: Array<{ id: string; preset: string; version: number }>;
  version: number;
  pendingAction: Action | null;
  stepUp: (action: string, parts: Part[]) => Promise<void>;
  onChanged: () => void;
}
interface Progress {
  id: string;
  state: string;
  steps: Array<{ component: string; state: string }>;
}
const stateNames: Record<string, string> = {
  access_blocked: 'Access stopped',
  purging_active: 'Removing active records',
  awaiting_processors: 'Waiting for service providers',
  awaiting_backup_expiry: 'Waiting for backup confirmation',
  completed: 'Confirmed cleanup complete',
  pending: 'Waiting',
  leased: 'In progress',
  retry_pending: 'Waiting to retry',
  acknowledged: 'Confirmed',
  needs_operator: 'Needs support',
  restricted_retention: 'Restricted retention',
};
const componentNames: Record<string, string> = {
  active_store: 'Active records',
  private_objects: 'Private artwork',
  processors: 'Service providers',
  identity: 'Parent sign-in service',
  backups: 'Backups',
};
function progressText(p: Progress) {
  return (
    <div aria-live="polite">
      <p>
        <strong>{stateNames[p.state] ?? 'Checking progress'}</strong>
      </p>
      <ul>
        {p.steps.map((step) => (
          <li key={step.component}>
            {componentNames[step.component] ?? 'Cleanup step'} — {stateNames[step.state] ?? 'Checking'}
          </li>
        ))}
      </ul>
      <p>Kidbot cannot remove copies already downloaded to a device.</p>
    </div>
  );
}
/** Status-only cookie on the parent origin. Request details only when the
 * person explicitly asks, including on the generic signed-out screen.
 */
export function DeletionStatus() {
  const [result, setResult] = useState<Progress | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    setMessage('');
    try {
      setResult(await api<Progress>('/parent/deletion-status'));
    } catch (error) {
      setResult(null);
      setMessage(
        error instanceof ApiError && error.status === 404
          ? 'No deletion status is available in this browser.'
          : 'Unable to check progress. Try again when connected.',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void check();
        }}
      >
        Check deletion progress
      </button>
      {busy && <p role="status">Checking progress…</p>}
      {message && <p role="status">{message}</p>}
      {result && progressText(result)}
    </div>
  );
}
export function ParentPrivacy({ players, version, pendingAction, stepUp, onChanged }: Props) {
  const pending = pendingAction?.action.startsWith('privacy.') ? pendingAction : null;
  const [target, setTarget] = useState(() =>
    pending?.parts[0] === 'account' ? 'account' : String(pending?.parts[1] ?? ''),
  );
  const [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(''),
    [exportId, setExportId] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const download = useRef<AbortController | null>(null);
  const fileUrl = useRef<string | null>(null);
  const clearDownload = () => {
    download.current?.abort();
    download.current = null;
    if (fileUrl.current) URL.revokeObjectURL(fileUrl.current);
    fileUrl.current = null;
  };
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) clearDownload();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', clearDownload);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', clearDownload);
      clearDownload();
    };
  }, []);
  async function downloadExport() {
    if (!exportId || busy) return;
    clearDownload();
    const controller = new AbortController();
    download.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/v1/parent/exports/' + exportId, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json'))
        throw new Error();
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      fileUrl.current = url;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'kidbot-export.json';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => {
        if (fileUrl.current === url) {
          URL.revokeObjectURL(url);
          fileUrl.current = null;
        }
      }, 1000);
      setMessage('Your export was sent to this device for download.');
    } catch {
      if (!controller.signal.aborted)
        setMessage('This export is unavailable. Verify your sign-in and request it again.');
    } finally {
      if (download.current === controller) download.current = null;
      setBusy(false);
    }
  }
  const selected = players.find((p) => p.id === target);
  const account = target === 'account',
    valid = account || !!selected;
  const name = account
    ? 'this account and all its players'
    : (selected?.preset.replaceAll('_', ' ') ?? 'the selected player');
  async function submit(kind: 'delete' | 'export') {
    if (!valid || (kind === 'delete' && !confirmed)) return;
    const action = 'privacy.' + kind,
      scope = account ? 'account' : 'child',
      childId = selected?.id ?? null;
    const expectedVersion = account ? version : selected!.version;
    const parts: Part[] = [scope, childId, ...(kind === 'delete' ? [expectedVersion] : [])];
    setBusy(true);
    setMessage('');
    setExportId(null);
    try {
      if (pending?.action !== action || JSON.stringify(pending.parts) !== JSON.stringify(parts)) {
        await stepUp(action, parts);
        return;
      }
      const result = await api<{ id: string; state: string }>(
        '/parent/' + (kind === 'delete' ? 'deletions' : 'exports'),
        {
          body: { scope, childId, ...(kind === 'delete' ? { expectedVersion } : {}) },
          idempotencyKey: crypto.randomUUID(),
        },
      );
      if (kind === 'export') {
        setExportId(result.id);
        setMessage('Your private export is ready for 24 hours.');
      } else {
        setProgress(await api<Progress>('/parent/deletion-status'));
        setConfirmed(false);
        setTarget('');
        onChanged();
      }
    } catch (error) {
      setMessage(
        error instanceof ApiError && [401, 403].includes(error.status)
          ? 'Verify your sign-in again to continue.'
          : 'The request could not be confirmed. Check progress before trying again.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="privacy-heading">
      <h2 id="privacy-heading">Privacy</h2>
      <label htmlFor="privacy-scope">Choose what to manage</label>
      <select
        disabled={busy}
        id="privacy-scope"
        value={target}
        onChange={(e) => {
          clearDownload();
          setTarget(e.target.value);
          setConfirmed(false);
          setExportId(null);
          setMessage('');
        }}
      >
        <option value="">Choose a player or your account</option>
        {players.map((p) => (
          <option key={p.id} value={p.id}>
            {p.preset.replaceAll('_', ' ')}
          </option>
        ))}
        <option value="account">My account and all players</option>
      </select>
      <p>Download the profiles, device details, history and creations Kidbot still holds.</p>
      <button
        type="button"
        disabled={busy || !valid}
        onClick={() => {
          void submit('export');
        }}
      >
        Request private export
      </button>
      {exportId && (
        <p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void downloadExport();
            }}
          >
            Download private export
          </button>
        </p>
      )}
      <p>Deletion stops access immediately. Service-provider and backup cleanup can take longer.</p>
      <label>
        <input
          type="checkbox"
          checked={confirmed}
          disabled={!valid || busy}
          onChange={(e) => setConfirmed(e.target.checked)}
        />
        I want to delete {name}.
      </label>
      <button
        type="button"
        disabled={busy || !valid || !confirmed}
        onClick={() => {
          void submit('delete');
        }}
      >
        Confirm deletion
      </button>
      <p role="status">{busy ? 'Checking your request…' : message}</p>
      {progress && progressText(progress)}
      <DeletionStatus />
    </section>
  );
}
