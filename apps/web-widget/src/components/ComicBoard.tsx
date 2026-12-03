import { useContext, useEffect, useState } from 'react';
import { EmptyState } from './EmptyState.js';
import { LiveRegion } from './LiveRegion.js';
import { ageBandPresentation } from '../utils/ageBand.js';
import { buildAnnouncementState } from '../utils/announcementState.js';
import type { ScrapbookDraft } from '../utils/scrapbook.js';
import { defaultSessionContext, type SessionContext } from '../utils/sessionContext.js';
import { isStoryResult, type StoryPanel, type StoryResult } from '../utils/toolResult.js';
import { ActivityTransport, useToolCall } from '../utils/useToolCall.js';
import { isSpeechPlaybackAvailable, speakText, stopSpeaking } from '../utils/voicePlayback.js';

interface ComicBoardProps {
  sessionContext?: SessionContext;
  /** False while another tab is showing; narration stops when it flips false. */
  active?: boolean;
  onSaveToScrapbook?: (draft: ScrapbookDraft) => void;
}

const CONTINUE_PANELS = 2;
const CONTINUE_FROM_MAX = 240;

const artworkAltText = (imagePrompt: string) => `Story panel artwork: ${imagePrompt}`;

// A generator may number titles within its own batch. The board owns their
// position in the complete comic, including for narration and accessible headings.
const scenePanels = (result: StoryResult, theme: string): StoryPanel[] =>
  (result.panels ?? []).map((panel) => ({
    ...panel,
    title: panel.title
      .replace(/^Panel \d+(?:\s*[:—–-]\s*|$)/i, '')
      .replace(/\s+[—–-]\s*Panel \d+$/i, '')
      .trim() || theme,
  }));

export const PanelArtwork = ({ panel }: { panel: StoryPanel }) => {
  const altText = artworkAltText(panel.imagePrompt);
  const imageUrl = panel.imageUrl;
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);

  if (imageUrl && imageUrl !== failedImageUrl) {
    return (
      <img
        className="panel-artwork"
        src={imageUrl}
        alt={altText}
        onError={() => setFailedImageUrl(imageUrl)}
      />
    );
  }

  return (
    <div className="panel-artwork panel-artwork-placeholder" role="img" aria-label={altText}>
      <span className="panel-artwork-placeholder-sun" aria-hidden="true" />
      <span className="panel-artwork-placeholder-hill panel-artwork-placeholder-hill-back" aria-hidden="true" />
      <span className="panel-artwork-placeholder-hill" aria-hidden="true" />
    </div>
  );
};

const SkeletonPanels = ({ count }: { count: number }) => (
  <div className="panel-grid" aria-hidden="true">
    {Array.from({ length: count }, (_, index) => (
      <article key={index} className="panel-card skeleton">
        <div className="panel-artwork skeleton-block" />
        <div className="skeleton-line skeleton-title" />
        <div className="skeleton-line" />
        <div className="skeleton-line short" />
      </article>
    ))}
  </div>
);

export const ComicBoard = ({
  sessionContext = defaultSessionContext,
  active = true,
  onSaveToScrapbook,
}: ComicBoardProps) => {
  const standalone = useContext(ActivityTransport) !== null;
  const presentation = ageBandPresentation(sessionContext.ageBand);
  const [theme, setTheme] = useState('A brave turtle shares snacks');
  const [storyTheme, setStoryTheme] = useState(theme);
  const [panelCount, setPanelCount] = useState(presentation.defaultPanels);
  const [panels, setPanels] = useState<StoryPanel[]>([]);
  const [blocked, setBlocked] = useState<string | undefined>();
  const [speaking, setSpeaking] = useState(false);
  const [saved, setSaved] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const tool = useToolCall<StoryResult>('story_panels', isStoryResult, {
    blockedFallback: 'Kidbot paused this story idea.',
  });
  const safePanelCount = Number.isInteger(panelCount) && panelCount >= 2 && panelCount <= 8
    ? panelCount
    : 4;
  const announcement = buildAnnouncementState({
    loading: tool.loading,
    loadingMessage: continuing ? 'Kidbot is writing what happens next.' : 'Kidbot is planning story panels.',
    errorMessage: tool.error,
    urgentMessage: tool.unavailable ?? blocked,
    readyMessage: panels.length > 0 ? `Planned ${panels.length} panels.` : '',
  });

  useEffect(() => {
    if (!active) {
      stopSpeaking();
      setSpeaking(false);
    }
    return () => stopSpeaking();
  }, [active]);

  const handlePlan = async () => {
    stopSpeaking();
    setSpeaking(false);
    setPanels([]);
    setBlocked(undefined);
    setSaved(false);
    setContinuing(false);
    const outcome = await tool.run({ ...sessionContext, theme, panels: safePanelCount });
    if (outcome.kind === 'ok') {
      setStoryTheme(theme);
      setPanels(scenePanels(outcome.result, theme));
    } else if (outcome.kind === 'blocked') {
      setBlocked(outcome.message);
    }
  };

  const handleContinue = async () => {
    const last = panels[panels.length - 1];
    if (!last) return;
    stopSpeaking();
    setSpeaking(false);
    setBlocked(undefined);
    setSaved(false);
    setContinuing(true);
    const outcome = await tool.run({
      ...sessionContext,
      theme: storyTheme,
      panels: CONTINUE_PANELS,
      continueFrom: last.caption.slice(0, CONTINUE_FROM_MAX),
    });
    setContinuing(false);
    if (outcome.kind === 'ok') {
      const newPanels = scenePanels(outcome.result, storyTheme);
      setPanels((prev) => [...prev, ...newPanels]);
    } else if (outcome.kind === 'blocked') {
      setBlocked(outcome.message);
    }
  };

  const readAloud = () => {
    if (standalone) return;
    if (speaking) {
      stopSpeaking();
      setSpeaking(false);
      return;
    }
    const narration = panels.map((panel, index) => `Panel ${index + 1}: ${panel.title}. ${panel.caption}`).join(' ');
    const started = speakText(narration, { persona: 'explorer', onEnd: () => setSpeaking(false) });
    setSpeaking(started);
  };

  const saveStory = () => {
    if (panels.length === 0 || !onSaveToScrapbook) return;
    onSaveToScrapbook({ kind: 'story', title: storyTheme, panels });
    setSaved(true);
  };

  const showSkeleton = tool.loading && !continuing;

  return (
    <section className="panel comic-board" aria-busy={tool.loading}>
      <h2>Comic Storyboard</h2>
      <LiveRegion message={announcement.message} isAlert={announcement.isAlert} />
      <div className="control-row">
        <label htmlFor="theme">Theme</label>
        <input id="theme" value={theme} onChange={(event) => setTheme(event.target.value)} />
        {!presentation.simplified && (
          <>
            <label htmlFor="panels">Panels</label>
            <input
              id="panels"
              type="number"
              min={2}
              max={8}
              value={panelCount}
              onChange={(event) => setPanelCount(Number(event.target.value))}
            />
          </>
        )}
        <span className="locked-age">Age: {sessionContext.ageBand}</span>
        <button type="button" onClick={() => void handlePlan()} disabled={tool.loading}>
          {tool.loading && !continuing ? 'Planning...' : 'Plan Panels'}
        </button>
      </div>
      {tool.error && <p className="error">{tool.error}</p>}
      {tool.unavailable && <p className="degraded">{tool.unavailable}</p>}
      {blocked && <p className="blocked">{blocked}</p>}
      {showSkeleton && <SkeletonPanels count={safePanelCount} />}
      {panels.length === 0 && !tool.loading && !blocked && !tool.error && !tool.unavailable && (
        <EmptyState
          icon="📖"
          title="Make a comic!"
          hint={presentation.greeting}
          actionLabel="Start my story"
          onAction={() => void handlePlan()}
        />
      )}
      {panels.length > 0 && (
        <>
          <div className="control-row story-actions">
            {!standalone && <button
              type="button"
              disabled={!isSpeechPlaybackAvailable()}
              aria-pressed={speaking}
              onClick={readAloud}
            >
              {speaking ? 'Stop reading' : 'Read to me'}
            </button>}
            <button type="button" disabled={tool.loading || panels.length + CONTINUE_PANELS > 16} onClick={() => void handleContinue()}>
              {continuing ? 'Writing...' : 'What happens next?'}
            </button>
            {onSaveToScrapbook && (
              <button type="button" disabled={saved || tool.loading} onClick={saveStory}>
                {saved ? 'Saved to My Creations' : 'Save to My Creations'}
              </button>
            )}
          </div>
          <div className="panel-grid">
            {panels.map((panel, index) => (
              <article key={`${index}-${panel.title}`} className="panel-card">
                <PanelArtwork panel={panel} />
                <h3 aria-label={`Panel ${index + 1}: ${panel.title}`}>
                  <span className="panel-number" aria-hidden="true">{index + 1}</span> {panel.title}
                </h3>
                <p>{panel.caption}</p>
              </article>
            ))}
          </div>
        </>
      )}
      {continuing && tool.loading && <SkeletonPanels count={CONTINUE_PANELS} />}
    </section>
  );
};
