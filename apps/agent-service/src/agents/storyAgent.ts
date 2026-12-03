import type { AgeBand, StoryPanel, StoryRequest, StoryResponse } from '../types.js';
import {
  exceedsAgeBandThreshold,
  kidTone,
  moderateAsync,
  moderateWithoutProvider,
  safeSystemPrompt,
} from '../guardrails.js';
import {
  MalformedOutputError,
  ModerationFailureError,
  UnsafeOutputError,
  type ModelProvider,
} from '../provider.js';
import {
  decodeBoundedImageBase64,
  defaultMaxGeneratedImageBytes,
} from '../imageAssetStore.js';
import { asRecord, cleanText, extractJson } from '../structuredOutput.js';

export interface StoryGenerationOptions {
  resolveGeneratedImageUrl?: (
    panel: StoryPanel,
    pngBase64: string,
    signal?: AbortSignal,
  ) => Promise<string> | string;
  maxGeneratedImageBytes?: number;
  signal?: AbortSignal;
}

/** Theme plus the continuation caption, moderated together as one input. */
export const storyModerationInput = (request: StoryRequest): string =>
  request.continueFrom ? `${request.theme}\n${request.continueFrom}` : request.theme;

type Scene = readonly [title: string, caption: string];
type Adventure = { cue?: RegExp; opening: Scene[]; next: Scene[] };

// These short scenes join the different adventures in a shared ending.
const keepsakeScenes: Scene[] = [
  ['A Pocket Book', 'How could they remember this day? They folded a sheet of paper into a tiny book.'],
  ['The First Sketch', 'One friend drew their favorite moment on the first page. A crayon rolled away.'],
  ['A Wiggly Line', 'The rolling crayon left a wiggly line. It looked just like the path they had taken!'],
  ['Follow the Line', 'They followed the crayon line with a finger and drew a star where their adventure began.'],
  ['A Missing Turn', 'One bend was missing from the map. They walked back together to look for it.'],
  ['Three Pebbles', 'By the bend they found three striped pebbles. They drew three stripes on the map.'],
  ['Turn the Page', 'A visitor traced the stripes and asked for a turn. The friends held the book open.'],
  ['A Map Test', 'The visitor followed the map but stopped at the fork. Which way did the stripes point?'],
  ['One Small Arrow', 'The friends added a bright arrow at the fork. This time the visitor knew just where to go.'],
  ['Back Again', 'The visitor came back waving a leaf. Its shape matched the star on the first page.'],
  ['A Leaf Print', 'They tucked the leaf under the paper and rubbed a crayon over it. A star appeared!'],
  ['Room for Tomorrow', 'They signed the little book with star shapes and saved its last page for another adventure.'],
];

const createPanels = (request: StoryRequest): StoryPanel[] => {
  const { theme, continueFrom, ageBand = '7-9' } = request;
  const subject = theme.match(/^(\p{Lu}\p{Ll}+(?: \p{Lu}\p{Ll}+)*) and\b/u)?.[1]
    ?? theme.match(/^([\p{L}'’-]+(?: [\p{L}'’-]+){0,3}) (?:finds?|helps?|shares?)\b/iu)?.[1];
  const protagonist = subject && subject.length <= 40 ? subject : undefined;
  const lead = protagonist ?? 'One friend';
  const light = /\bfirefl(?:y|ies)\b/i.test(theme) ? 'a firefly' : 'a little light';
  const guide = /\bmoths?\b/i.test(theme) ? 'A tiny moth' : 'A friend';
  const turn = {
    '4-6': 'A light winked in the dark.',
    '7-9': 'Beyond the trees, a light winked and went dark.',
    '10-12': 'The drums grew louder, but the lights vanished around the curve.',
  }[ageBand];
  const adventures: Adventure[] = [
    { cue: /\b(lanterns?|firefl(?:y|ies)|parade|glow)\b/i, opening: [
      ['Under a Leaf', `${lead} spotted ${light} under a leaf at dusk.`],
      ['The Missing Drums', '"I lost the parade," came a small voice. "Can you hear its drums?"'],
      ['A Ribbon on the Gate', `${guide} spotted a lantern ribbon on the gate. Its tail pointed down the lane.`],
      ['Around the Bend', `${lead} carried a lantern to the bend. ${turn}`],
    ], next: [
      ['Two Blinks', `${lead} held a lantern high. Across the bend, ${light} blinked twice.`],
      ['An Answering Light', 'Two blinks answered from down the path. The friends followed the lights and caught up with the others.'],
    ] },
    { cue: /\b(seeds?|sprouts?|garden|planted)\b/i, opening: [
      ['The Split Packet', `${lead} found a seed packet with a split seam. A seed rolled out.`],
      ['One Empty Pot', 'The seed stopped beside an empty pot. The friends filled it with soil.'],
      ['A Thumbprint', 'One thumb made a little hole. In went the seed, with soil tucked over it.'],
      ['Rain for One', 'They poured a capful of water into the pot and set it in the sun.'],
    ], next: [
      ['A Green Tip', 'A green tip poked out of the soil. The friends marked its spot with a smooth stone.'],
      ['A Morning Visitor', 'A ladybug landed on the stone, then climbed onto the new leaf. Everyone leaned in to see.'],
    ] },
    { cue: /\b(snacks?|picnic|berries|cookies?)\b/i, opening: [
      ['A Shady Spot', `${lead} set a picnic basket under a tree and spread out a cloth.`],
      ['An Extra Guest', 'A shy guest peeked out from behind the basket. Every plate was full.'],
      ['A Leaf for a Plate', 'The friends found a wide leaf and set it beside their plates.'],
      ['Pass It Along', 'Each friend put a bite on the leaf. The guest slid closer to the circle.'],
    ], next: [
      ['One Snack Left', 'One snack was left in the basket. The friends broke it into little pieces to share.'],
      ['The Last Crumb', 'An ant lifted the last crumb. They watched it carry the crumb all the way home.'],
    ] },
  ];
  const fallback: Adventure = { opening: [
    ['The Drawing', `The friends found a drawing called “${theme.trim()}”.`],
    ['A Loose Corner', 'One corner of the picture lifted in the breeze. A friend caught it before it flew away.'],
    ['Paper Wings', 'They folded the picture into a bird. The lines of the drawing ran along its wings.'],
    ['First Flight', 'They let the paper bird go. It looped over a tree and sailed out of sight.'],
  ], next: [
    ['A Soft Tap', 'Tap, tap! A folded paper bird landed at their feet with a note under one wing.'],
    ['Under the Wing', 'The note asked for a new wingtip. The friends fixed its fold, and the bird glided back.'],
  ] };
  // Exact matches resume the story even when the last scene contains another
  // adventure's cue. Older boards and custom captions join at the follow-up.
  const known = continueFrom && [...adventures, fallback].find(({ opening, next }) =>
    [...opening, ...next].some(([, caption]) => caption === continueFrom));
  const adventure = known || adventures.find(({ cue }) => continueFrom && cue?.test(continueFrom))
    || adventures.find(({ cue }) => cue?.test(theme)) || fallback;
  const scenes = [...adventure.opening, ...adventure.next, ...keepsakeScenes];
  let start = 0;
  if (continueFrom) {
    const previous = scenes.findIndex(([, caption]) => caption === continueFrom);
    start = previous < 0 ? adventure.opening.length : previous + 1;
  }
  return Array.from({ length: request.panels }, (_, index) => {
    const [title, caption] = scenes[(start + index) % scenes.length]!;
    // Keep free-form premises visible once even when we cannot name their lead.
    const openingTitle = index === 0 && !protagonist && adventure !== fallback ? theme : title;
    return {
      title: continueFrom ? title : `${openingTitle} — Panel ${index + 1}`,
      caption,
      imagePrompt: `${caption} Bright, friendly comic art.`,
      imageUrl: null,
    };
  });
};

const repairPanels = (value: unknown, request: StoryRequest): StoryPanel[] | undefined => {
  const root = asRecord(value);
  const rawPanels = Array.isArray(root?.panels)
    ? root.panels
    : Array.isArray(value)
      ? value
      : undefined;
  if (!rawPanels) {
    return undefined;
  }

  const targetCount = Math.min(8, Math.max(2, request.panels));
  const panels = rawPanels.slice(0, targetCount).map((entry, index): StoryPanel => {
    const record = asRecord(entry) ?? {};
    const fallbackTitle = `${request.theme} - Panel ${index + 1}`;
    const title = cleanText(record.title, fallbackTitle, 80);
    const caption = cleanText(record.caption, `A friendly moment in ${request.theme}.`, 160);
    const imagePrompt = cleanText(
      record.imagePrompt,
      `${request.theme}, panel ${index + 1}, kid-safe comic art, bright simple shapes`,
      220,
    );
    return {
      title,
      caption,
      imagePrompt,
      imageUrl: null,
    };
  });

  return panels.length >= 2 ? panels : undefined;
};

const attachGeneratedImages = async (
  panels: StoryPanel[],
  provider: ModelProvider,
  ageBand: AgeBand,
  options: StoryGenerationOptions = {},
): Promise<StoryPanel[]> => {
  if (!provider.generateImage) {
    return panels;
  }
  const moderateImage = provider.moderateImage;
  if (!moderateImage) {
    throw new ModerationFailureError('Generated-image moderation is unavailable');
  }

  const generatedImages = new Array<{ panel: StoryPanel; pngBase64: string }>(panels.length);
  let nextIndex = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && nextIndex < panels.length) {
      const index = nextIndex;
      nextIndex += 1;
      const panel = panels[index];
      if (!panel) continue;
      try {
        options.signal?.throwIfAborted();
        const pngBase64 = await provider.generateImage?.({
          prompt: panel.imagePrompt,
          size: '1024x1024',
        });

        if (!pngBase64) {
          throw new MalformedOutputError('Provider image output did not include base64 data');
        }
        decodeBoundedImageBase64(
          pngBase64,
          options.maxGeneratedImageBytes ?? defaultMaxGeneratedImageBytes,
        );
        let imageModeration;
        try {
          imageModeration = await moderateImage(pngBase64);
        } catch (error) {
          if (error instanceof ModerationFailureError) {
            throw error;
          }
          throw new ModerationFailureError('Generated-image moderation failed');
        }
        if (imageModeration.blocked) {
          throw new UnsafeOutputError(imageModeration.reason ?? 'Generated image was unsafe');
        }
        const exceededCategory = exceedsAgeBandThreshold(
          imageModeration.categoryScores,
          ageBand,
        );
        if (exceededCategory) {
          throw new UnsafeOutputError(`Generated image exceeded ${exceededCategory} threshold`);
        }
        generatedImages[index] = { panel, pngBase64 };
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, panels.length) }, () => worker()));
  options.signal?.throwIfAborted();

  const stored: StoryPanel[] = [];
  for (const entry of generatedImages) {
    if (!entry) {
      throw new MalformedOutputError('Provider did not generate every story image');
    }
    options.signal?.throwIfAborted();
    const { panel, pngBase64 } = entry;
    stored.push({
      ...panel,
      imageUrl: options.resolveGeneratedImageUrl
        ? await options.resolveGeneratedImageUrl(panel, pngBase64, options.signal)
        : `data:image/png;base64,${pngBase64}`,
    });
  }
  return stored;
};

const planStoryWithProvider = async (
  request: StoryRequest,
  provider: ModelProvider,
  options: StoryGenerationOptions = {},
): Promise<StoryResponse> => {
  const inputModeration = await moderateAsync(storyModerationInput(request), provider, request.ageBand);
  if (inputModeration.blocked) {
    return { blocked: true, message: inputModeration.message };
  }

  const tone = kidTone(request.ageBand ?? '7-9');
  const raw = await provider.generateText({
    task: 'story',
    system: safeSystemPrompt,
    user: [
      'Return only JSON with this shape: {"panels":[{"title":"","caption":"","imagePrompt":"","imageUrl":null}]}',
      request.continueFrom
        ? `Continue an existing story with exactly ${request.panels} new comic panels that pick up right after this moment: "${request.continueFrom}". Keep the same characters and end on a satisfying note.`
        : `Create exactly ${request.panels} coherent comic panels with a clear beginning, middle, and ending.`,
      `Theme: ${request.theme}`,
      `Tone: ${tone.sentenceLength}; ${tone.vocabulary}`,
      'Keep it age-appropriate. Avoid scary, violent, romantic, adult, or personal-data content.',
      'Each imageUrl must be null.',
    ].join('\n'),
    maxTokens: 900,
    temperature: 0.55,
  });
  const repaired = repairPanels(extractJson(raw), request);
  if (!repaired || repaired.length !== request.panels) {
    throw new MalformedOutputError('Provider story output did not match the expected panel shape');
  }

  const outputText = repaired
    .map((panel) => `${panel.title} ${panel.caption} ${panel.imagePrompt}`)
    .join(' ');
  const outputModeration = await moderateAsync(outputText, provider, request.ageBand);
  if (outputModeration.blocked) {
    throw new UnsafeOutputError(outputModeration.message);
  }
  const panels = await attachGeneratedImages(
    repaired,
    provider,
    request.ageBand ?? '7-9',
    options,
  );

  return {
    blocked: false,
    theme: request.theme,
    panels,
  };
};

export function planStory(request: StoryRequest): StoryResponse;
export function planStory(
  request: StoryRequest,
  provider: ModelProvider,
  options?: StoryGenerationOptions,
): Promise<StoryResponse>;
export function planStory(
  request: StoryRequest,
  provider?: ModelProvider,
  options: StoryGenerationOptions = {},
): StoryResponse | Promise<StoryResponse> {
  if (provider) {
    return planStoryWithProvider(request, provider, options);
  }

  const inputModeration = moderateWithoutProvider(storyModerationInput(request));
  if (inputModeration.blocked) {
    return { blocked: true, message: inputModeration.message };
  }

  const panels = createPanels(request);
  const outputModeration = moderateWithoutProvider(panels.map((panel) => panel.caption).join(' '));
  if (outputModeration.blocked) {
    return { blocked: true, message: outputModeration.message };
  }

  return {
    blocked: false,
    theme: request.theme,
    panels,
  };
}
