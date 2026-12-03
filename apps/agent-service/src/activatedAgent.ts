import { timingSafeEqual } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import { z } from 'zod';
import { craftVoiceReply } from './agents/voiceAgent.js';
import { planStory } from './agents/storyAgent.js';
import { generateColoringOutline } from './agents/imageAgent.js';
import { planExperiment } from './agents/experimentAgent.js';
import { createOpenAIProvider, ProviderUnavailableError } from './provider.js';
import {
  ageBandValues,
  voiceRequestSchema,
  storyRequestSchema,
  coloringRequestSchema,
  scienceRequestSchema,
} from './types.js';

const railwayHosted = () => Boolean(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_SERVICE_ID);
export const legacyAgentEnabled = () =>
  !railwayHosted() &&
  (process.env.NODE_ENV === 'test' ||
    (process.env.NODE_ENV !== 'production' &&
      process.env.KIDBOT_LOCAL_DEV === '1' &&
      (process.env.FALLBACK_WIDGET === '1' || process.env.KIDBOT_STUB_PROVIDER === '1')));
export const legacyAgentGate: RequestHandler = (_req, res, next) => {
  if (legacyAgentEnabled()) {
    next();
    return;
  }
  res.status(403).json({ error: { code: 'first_party_activation_required' } });
};
type Options = { authorityOrigin: string; serviceToken: string } & (
  | { mode: 'synthetic' }
  | { mode: 'openai'; apiKey: string; project: string }
);
const claimSchema = z
  .object({
    activity: z.enum(['voice', 'story', 'coloring', 'science']),
    ageBand: z.enum(ageBandValues),
    input: z.record(z.unknown()),
  })
  .strict();
const safeMatch = (given: string | undefined, expected: string) => {
  const left = Buffer.from(given ?? '');
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
};
export function createActivatedAgentRouter(options: Options) {
  const url = new URL(options.authorityOrigin);
  const synthetic = options.mode === 'synthetic';
  if (
    url.origin !== options.authorityOrigin ||
    options.serviceToken.length < 32 ||
    (synthetic
      ? railwayHosted() || process.env.NODE_ENV !== 'test' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      : url.protocol !== 'https:' || !options.project.trim() || !options.apiKey.trim())
  )
    throw new Error('Invalid activated service configuration');
  const router = express.Router();
  router.post('/', (req, res, next) => {
    void (async () => {
      const ticket = req.header('x-kidbot-job') ?? '';
      if (
        !ticket ||
        !/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
        !safeMatch(req.header('authorization'), 'Bearer ' + options.serviceToken) ||
        req.header('transfer-encoding') ||
        Number(req.header('content-length') ?? 0) !== 0
      ) {
        res.status(403).json({ error: { code: 'job_required' } });
        return;
      }
      const abort = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
      async function check(stage: string, body?: unknown, stageSignal = signal) {
        const response = await fetch(url.origin + '/internal/control-jobs/' + stage, {
          method: 'POST',
          signal: stageSignal,
          redirect: 'error',
          headers: {
            authorization: 'Bearer ' + options.serviceToken,
            'x-kidbot-job': ticket,
            'content-type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok) throw new ProviderUnavailableError('Job unavailable');
        const data: unknown = await response.json();
        if (stage !== 'claim' && stage !== 'asset')
          return z
            .object({ allowed: z.literal(true) })
            .strict()
            .parse(data);
        return data;
      }
      try {
        // The agent takes no prompt, profile or age from its caller. Exactly one
        // successful claim yields the input admitted by the authenticated BFF.
        const assignment = claimSchema.parse(await check('claim'));
        const input = { ...assignment.input, ageBand: assignment.ageBand };
        const provider =
          options.mode === 'openai'
            ? createOpenAIProvider(options.apiKey, {
                project: options.project,
                signal,
                check: async (stage, model, attemptSignal) => {
                  const endpoint = stage.startsWith('moderate-')
                    ? 'moderations'
                    : stage === 'generate-text'
                      ? 'chat/completions'
                      : 'images/generations';
                  await check(
                    stage,
                    {
                      processor: 'openai',
                      project: options.project,
                      model,
                      endpoint: 'https://api.openai.com/v1/' + endpoint,
                      modality: stage.endsWith('-image') ? 'image' : 'text',
                    },
                    AbortSignal.any([signal, attemptSignal]),
                  );
                },
              })
            : undefined;
        await check('execute');
        let result;
        switch (assignment.activity) {
          case 'voice': {
            const payload = voiceRequestSchema.strict().parse(input);
            result = provider ? await craftVoiceReply(payload, provider) : craftVoiceReply(payload);
            break;
          }
          case 'story': {
            const payload = storyRequestSchema.strict().parse(input);
            result = provider
              ? await planStory(payload, provider, {
                  signal,
                  resolveGeneratedImageUrl: async (_panel, bytes) => {
                    // The control service owns the private asset key and rechecks scope
                    // before accepting the bounded moderated bytes.
                    const { assetId } = z
                      .object({ assetId: z.string().uuid() })
                      .parse(await check('asset', { pngBase64: bytes }));
                    return '/api/v1/play/assets/' + assetId;
                  },
                })
              : planStory(payload);
            break;
          }
          case 'coloring': {
            const payload = coloringRequestSchema.strict().parse(input);
            result = provider
              ? await generateColoringOutline(payload, provider)
              : generateColoringOutline(payload);
            break;
          }
          case 'science': {
            const payload = scienceRequestSchema.strict().parse(input);
            result = provider ? await planExperiment(payload, provider) : planExperiment(payload);
            break;
          }
        }
        await check('release');
        res.set('Cache-Control', 'no-store').json(result);
      } catch {
        res.status(403).json({ error: { code: 'job_unavailable' } });
      }
    })().catch(next);
  });
  return router;
}
