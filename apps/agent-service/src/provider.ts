import OpenAI from 'openai';

export interface TextGenerationRequest {
  task: 'voice' | 'story' | 'coloring' | 'science';
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface ImageGenerationRequest {
  prompt: string;
  size?: '1024x1024' | '1536x1024' | '1024x1536';
}

export interface ProviderModerationResult {
  blocked: boolean;
  reason?: string;
  /** Provider category scores in the 0..1 range, when the provider returns them. */
  categoryScores?: Record<string, number>;
}

export interface ModelProvider {
  generateText(request: TextGenerationRequest, signal?: AbortSignal): Promise<string>;
  generateImage?(request: ImageGenerationRequest, signal?: AbortSignal): Promise<string>;
  moderateImage?(pngBase64: string, signal?: AbortSignal): Promise<ProviderModerationResult>;
  moderateText(text: string, signal?: AbortSignal): Promise<ProviderModerationResult>;
}

export const bindProviderSignal = (
  provider: ModelProvider,
  signal: AbortSignal,
): ModelProvider => ({
  generateText: (request) => provider.generateText(request, signal),
  ...(provider.generateImage
    ? { generateImage: (request: ImageGenerationRequest) => provider.generateImage!(request, signal) }
    : {}),
  ...(provider.moderateImage
    ? { moderateImage: (pngBase64: string) => provider.moderateImage!(pngBase64, signal) }
    : {}),
  moderateText: (text) => provider.moderateText(text, signal),
});

export type ProviderFallbackReason =
  | 'moderation_failure'
  | 'generation_timeout'
  | 'malformed_output'
  | 'unsafe_output'
  | 'provider_unavailable';

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly reason: ProviderFallbackReason,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ModerationFailureError extends ProviderError {
  constructor(message = 'Provider moderation failed') {
    super(message, 'moderation_failure');
  }
}

export class GenerationTimeoutError extends ProviderError {
  constructor(message = 'Provider generation timed out') {
    super(message, 'generation_timeout');
  }
}

export class MalformedOutputError extends ProviderError {
  constructor(message = 'Provider returned malformed output') {
    super(message, 'malformed_output');
  }
}

export class UnsafeOutputError extends ProviderError {
  constructor(message = 'Provider returned unsafe output') {
    super(message, 'unsafe_output');
  }
}

export class ProviderUnavailableError extends ProviderError {
  constructor(message = 'Provider unavailable') {
    super(message, 'provider_unavailable');
  }
}

export interface ProviderFailurePolicy {
  allowFallback: boolean;
}

type ProviderFailurePolicyEnv = Partial<
  Record<'NODE_ENV' | 'KIDBOT_LOCAL_DEV' | 'PROVIDER_FAILURE_POLICY', string>
>;

export const parseProviderFailurePolicy = (
  env: ProviderFailurePolicyEnv,
): ProviderFailurePolicy => {
  const explicit = env.PROVIDER_FAILURE_POLICY?.trim().toLowerCase();
  if (explicit && explicit !== 'fallback' && explicit !== '503') {
    throw new Error('PROVIDER_FAILURE_POLICY must be fallback or 503.');
  }
  if (env.NODE_ENV === 'production' && explicit === 'fallback') {
    throw new Error('PROVIDER_FAILURE_POLICY=fallback is not allowed in production.');
  }

  if (explicit === 'fallback') {
    return { allowFallback: true };
  }
  if (explicit === '503') {
    return { allowFallback: false };
  }

  return { allowFallback: env.NODE_ENV !== 'production' };
};

export const classifyProviderError = (error: unknown): ProviderFallbackReason => {
  if (error instanceof ProviderError) {
    return error.reason;
  }
  return 'provider_unavailable';
};

export interface ProviderRetryOptions {
  timeoutMs: number;
  retries: number;
}

type ProviderRetryEnv = Partial<
  Record<'PROVIDER_TIMEOUT_MS' | 'PROVIDER_RETRIES', string>
>;

const parseBoundedInteger = (
  name: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
};

export const parseProviderRetryOptions = (
  env: ProviderRetryEnv = process.env,
): ProviderRetryOptions => ({
  timeoutMs: parseBoundedInteger('PROVIDER_TIMEOUT_MS', env.PROVIDER_TIMEOUT_MS, 15_000, 1, 180_000),
  retries: parseBoundedInteger('PROVIDER_RETRIES', env.PROVIDER_RETRIES, 1, 0, 2),
});

export const withProviderRetry = async <T>(
  operation: (signal: AbortSignal) => Promise<T>,
  { timeoutMs, retries }: ProviderRetryOptions,
  outerSignal?: AbortSignal,
): Promise<T> => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (outerSignal?.aborted) {
      throw new ProviderUnavailableError('Provider request cancelled');
    }
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(new GenerationTimeoutError()),
      timeoutMs,
    );
    const signal = outerSignal
      ? AbortSignal.any([outerSignal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return await Promise.race([operation(signal), aborted]);
    } catch (error) {
      if (timeoutController.signal.aborted) {
        throw new GenerationTimeoutError();
      }
      if (outerSignal?.aborted) {
        throw new ProviderUnavailableError('Provider request cancelled');
      }
      if (error instanceof ProviderError) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw new ProviderUnavailableError();
};

export interface SafeProviderErrorSummary {
  classification: ProviderFallbackReason;
  status?: number;
}

const readProviderStatus = (error: unknown): number | undefined => {
  try {
    if (typeof error !== 'object' || error === null || !('status' in error)) {
      return undefined;
    }
    const status = Reflect.get(error, 'status');
    return typeof status === 'number'
      && Number.isInteger(status)
      && status >= 400
      && status <= 599
      ? status
      : undefined;
  } catch {
    return undefined;
  }
};

export const safeProviderErrorSummary = (error: unknown): SafeProviderErrorSummary => {
  const status = readProviderStatus(error);
  return {
    classification: classifyProviderError(error),
    ...(status === undefined ? {} : { status }),
  };
};

export type ProviderStage = 'moderate-text' | 'generate-text' | 'moderate-image' | 'generate-image';
export interface ProviderStageGuard {
  project: string;
  signal: AbortSignal;
  check(stage: ProviderStage, model: string, signal: AbortSignal): Promise<void>;
}
class PinnedOpenAI extends OpenAI {
  protected override async prepareRequest(request: {redirect?: 'follow'|'error'|'manual'}): Promise<void> {
    request.redirect='error';
  }
}
export const createOpenAIProvider = (apiKey: string | undefined, guard?: ProviderStageGuard): ModelProvider | undefined => {
  if (!apiKey?.trim()) {
    return undefined;
  }

  const { timeoutMs, retries } = parseProviderRetryOptions();
  // Explicit retries below are the only retry owner. Every attempt on an
  // activated job must pass its live policy check before any external call.
  if(guard && process.env.DEBUG==='true') throw new Error('Provider debug logging cannot be enabled for child work');
  const client=guard ? new PinnedOpenAI({apiKey,maxRetries:0,project:guard.project,organization:null,
    baseURL:'https://api.openai.com/v1'}) : new OpenAI({apiKey,maxRetries:0});
  const cancellation=(outer?:AbortSignal)=>guard && outer?AbortSignal.any([guard.signal,outer]):guard?.signal??outer;
  const generationModel = process.env.KIDBOT_OPENAI_MODEL ?? 'gpt-4o-mini';
  const imageModel = process.env.KIDBOT_OPENAI_IMAGE_MODEL ?? 'gpt-image-2';
  const moderationModel = process.env.KIDBOT_OPENAI_MODERATION_MODEL ?? 'omni-moderation-latest';

  const moderateInput = async (
    input: OpenAI.ModerationCreateParams['input'],
    outerSignal?: AbortSignal,
  ): Promise<ProviderModerationResult> => {
    let response;
    try {
      response = await withProviderRetry(
        async (signal) => {
          await guard?.check(typeof input === 'string' ? 'moderate-text' : 'moderate-image',moderationModel,signal);
          signal.throwIfAborted();
          return client.moderations.create(
          { model: moderationModel, input },
          { signal },
          );
        },
        { timeoutMs, retries },
        cancellation(outerSignal),
      );
    } catch {
      throw new ModerationFailureError();
    }

    const result = response.results[0];
    if (!result) {
      throw new ModerationFailureError('Provider moderation returned no result');
    }
    const rawScores = (result as unknown as { category_scores?: Record<string, unknown> }).category_scores;
    const categoryScores = rawScores
      ? Object.fromEntries(
          Object.entries(rawScores).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
        )
      : undefined;
    return {
      blocked: Boolean(result.flagged),
      reason: result.flagged ? 'Provider moderation flagged the content.' : undefined,
      ...(categoryScores ? { categoryScores } : {}),
    };
  };

  return {
    async generateText(request, outerSignal) {
      const response = await withProviderRetry(
        async (signal) => {
          await guard?.check('generate-text',generationModel,signal);
          signal.throwIfAborted();
          return client.chat.completions.create({
            model: generationModel,
            ...(guard ? {store:false} : {}),
            temperature: request.temperature ?? 0.4,
            max_tokens: request.maxTokens ?? 700,
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.user },
            ],
          }, { signal });
        },
        { timeoutMs, retries },
        cancellation(outerSignal),
      );

      return response.choices[0]?.message?.content?.trim() ?? '';
    },
    async generateImage(request, outerSignal) {
      const response = await withProviderRetry(
        async (signal) => {
          await guard?.check('generate-image',imageModel,signal);
          signal.throwIfAborted();
          return client.images.generate({
            model: imageModel,
            prompt: request.prompt,
            n: 1,
            size: request.size ?? '1024x1024',
            quality: 'low',
            output_format: 'png',
          }, { signal });
        },
        { timeoutMs, retries },
        cancellation(outerSignal),
      );

      const base64 = response.data?.[0]?.b64_json?.trim();
      if (!base64) {
        throw new MalformedOutputError('Provider image output did not include base64 data');
      }

      return base64;
    },
    async moderateImage(pngBase64, outerSignal) {
      if (!pngBase64.trim()) {
        throw new ModerationFailureError('Generated image was empty');
      }
      return moderateInput([
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${pngBase64}` },
        },
      ], outerSignal);
    },
    async moderateText(text, outerSignal) {
      if (!text.trim()) {
        return { blocked: false };
      }
      return moderateInput(text, outerSignal);
    },
  };
};
