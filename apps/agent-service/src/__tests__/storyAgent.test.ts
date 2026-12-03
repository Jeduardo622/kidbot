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

  it('introduces Blue Fox, gives the friends a clue, and leads into their lantern signal', () => {
    const theme = 'Blue Fox and a tiny moth help a lost firefly find the lantern parade.';
    const opening = planStory({ theme, panels: 4, ageBand: '7-9' }).panels!;
    const captions = opening.map(panel => panel.caption);
    for (const panel of opening) {
      expect(panel.caption.toLowerCase()).not.toContain(theme.toLowerCase());
      expect(panel.title).not.toContain(theme);
      expect(panel.caption).not.toMatch(/vocabulary|reading level/i);
    }
    expect(captions[0]).toMatch(/Blue Fox.*firefly/);
    expect(captions[1]).toMatch(/parade/);
    expect(captions[2]).toMatch(/moth.*ribbon/i);
    expect(captions[3]).toMatch(/lantern.*bend/i);
    const next = planStory({ theme, panels: 2, ageBand: '7-9', continueFrom: captions[3] }).panels!;
    expect(next.map(panel => panel.title)).toEqual(['Two Blinks', 'An Answering Light']);
    expect(new Set([...captions, ...next.map(panel => panel.caption)]).size).toBe(6);
  });

  it.each(['A friendly garden', 'A picnic with berries', 'A clock that draws maps'])(
    'plans the same distinct scenes in one batch or across a continuation for %s', (theme) => {
      for (const ageBand of ['4-6', '7-9', '10-12'] as const) {
        const full = planStory({ theme, ageBand, panels: 8 }).panels!;
        const first = planStory({ theme, ageBand, panels: 3 }).panels!;
        const rest = planStory({ theme, ageBand, panels: 5, continueFrom: first[2]!.caption }).panels!;
        expect([...first, ...rest].map(panel => panel.caption)).toEqual(full.map(panel => panel.caption));
        expect(new Set(full.map(panel => panel.caption)).size).toBe(8);
        expect(new Set(full.slice(0, 4).map(panel => panel.title.replace(/ — Panel \d+$/, ''))).size).toBe(4);
      }
    },
  );

  it.each([
    ['A brave turtle shares snacks', 'A brave turtle'],
    ['Blue Fox finds a lost firefly', 'Blue Fox'],
  ])('keeps the protagonist of %s in the opening scene', (theme, lead) => {
    const first = planStory({ theme, panels: 4 }).panels![0]!;
    expect(first.caption).toContain(lead);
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
