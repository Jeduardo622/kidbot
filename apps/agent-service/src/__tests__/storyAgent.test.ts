import { describe, expect, it } from 'vitest';
import { planStory } from '../agents/storyAgent.js';

describe('story agent', () => {
  it('creates the requested number of panels', () => {
    const response = planStory({ theme: 'Friendly dragon learns to share', panels: 3, ageBand: '7-9' });
    expect(response.blocked).toBe(false);
    expect(response.panels).toHaveLength(3);
    response.panels?.forEach((panel, index) => {
      expect(panel.title).toContain(`Panel ${index + 1}`);
      expect(panel.imageUrl).toBeNull();
    });
  });

  it('blocks themes flagged by moderation', () => {
    const response = planStory({ theme: 'A violent fight', panels: 2, ageBand: '7-9' });
    expect(response.blocked).toBe(true);
  });

  it('takes the lantern parade past its opening and follows each new caption to the board limit', () => {
    const theme = 'Blue Fox and a tiny moth help a lost firefly find the lantern parade.';
    const opening = planStory({ theme, panels: 2, ageBand: '7-9' }).panels!;
    const captions = opening.map((panel) => panel.caption);
    while (captions.length < 16) {
      const next = planStory({ theme, panels: 2, ageBand: '7-9', continueFrom: captions.at(-1) }).panels!;
      expect(next).toHaveLength(2);
      for (const panel of next) {
        expect(panel.title).not.toMatch(/panel\s+\d/i);
        expect(panel.caption.toLowerCase()).not.toContain(theme.toLowerCase());
        expect(captions).not.toContain(panel.caption);
        captions.push(panel.caption);
      }
    }
    expect(captions[2]).toMatch(/firefly|lantern/i);
    expect(captions[3]).toMatch(/blink|glow|light/i);
  });

  it('follows the last scene when a story takes a new direction', () => {
    const request = { theme: 'A day with friends', panels: 2 };
    const garden = planStory({ ...request, continueFrom: 'The friends have just planted their last seed.' });
    const lights = planStory({ ...request, continueFrom: 'A lantern glows beside the trail.' });
    expect(garden.panels?.[0]?.caption).toMatch(/seed|sprout|soil/i);
    expect(lights.panels?.[0]?.caption).toMatch(/lantern|light/i);
    expect(garden.panels).not.toEqual(lights.panels);
  });

  it('moderates the preceding caption before continuing a safe theme', () => {
    const result = planStory({ theme: 'A lantern parade', panels: 2, continueFrom: 'A violent fight' });
    expect(result.blocked).toBe(true);
    expect(result.panels).toBeUndefined();
  });
});
