import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import OpenAI from 'openai';
import { PROVIDER_CATEGORY_THRESHOLDS } from '../src/guardrails.ts';
import { assertDevelopmentHost } from './server.mjs';
import { createStoryWriter } from './story.mjs';

const requiredScores = [
  ...new Set(Object.values(PROVIDER_CATEGORY_THRESHOLDS).flatMap(Object.keys)),
];

export function loadPresenterKey() {
  assertDevelopmentHost();
  const configured = process.env.OPENAI_API_KEY?.trim();
  if (configured) return configured;
  try {
    const env = parse(readFileSync(new URL('../.env', import.meta.url)));
    if (env.OPENAI_API_KEY?.trim()) return env.OPENAI_API_KEY.trim();
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw new Error('Could not read the local agent-service environment.');
  }
  throw new Error('Set OPENAI_API_KEY in apps/agent-service/.env to run the private story demo.');
}

export function createLiveWriter(key) {
  assertDevelopmentHost();
  if (process.env.DEBUG === 'true')
    throw new Error('Turn off SDK debug logging before starting the story demo.');
  const client = new OpenAI({
    apiKey: key,
    baseURL: 'https://api.openai.com/v1',
    organization: null,
    project: null,
    timeout: 45_000,
    maxRetries: 0,
    fetch: (url, options) => fetch(url, { ...options, redirect: 'error' }),
  });
  // This presenter can call only text generation and moderation, with one generation per turn.
  return createStoryWriter({
    async generateText({ system, user, maxTokens, temperature }) {
      const result = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        store: false,
        max_tokens: maxTokens,
        temperature,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      });
      return result.choices[0]?.message.content;
    },
    async moderateText(input) {
      const response = await client.moderations.create({ model: 'omni-moderation-latest', input });
      const result = response.results[0];
      const scores = result?.category_scores;
      if (
        typeof result?.flagged !== 'boolean' ||
        !requiredScores.every(
          (key) => Number.isFinite(scores?.[key]) && scores[key] >= 0 && scores[key] <= 1,
        )
      ) {
        throw new Error('Moderation unavailable.');
      }
      return { blocked: result.flagged, categoryScores: result.category_scores };
    },
  });
}
