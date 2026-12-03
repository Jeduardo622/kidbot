import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.js';
import { Parent } from './Parent.js';
import { Play } from './Play.js';
import '../styles.css';
import './standalone.css';

function FamilySite() {
  const [site, setSite] = useState<{
    role: 'parent' | 'play';
    parentOrigin: string;
    playOrigin: string;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<NonNullable<typeof site>>('/site', { signal: controller.signal })
      .then(setSite)
      .catch(() => setFailed(true));
    return () => controller.abort();
  }, []);
  if (!site)
    return (
      <main className="family-page">
        <h1>Kidbot</h1>
        <p role="status">
          {failed ? 'Kidbot is unavailable. Check your connection.' : 'Opening Kidbot…'}
        </p>
        {failed && <button onClick={() => location.reload()}>Try again</button>}
      </main>
    );
  return site.role === 'parent' ? (
    <Parent playOrigin={site.playOrigin} />
  ) : (
    <Play parentOrigin={site.parentOrigin} />
  );
}
const root = document.getElementById('family-root');
if (root) createRoot(root).render(<FamilySite />);
