import { EnvError } from './env';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Gemini's 429 carries its own discriminator, so classification is free:
 * QuotaFailure.quotaId names the quota, and RetryInfo.retryDelay carries the
 * wait. There is no retry-after header — the delay is in the body.
 *
 * An unclassified 429 is treated as a rate limit: the caller retries once and
 * surfaces exhaustion only if that fails too, which is the safe reading in both
 * directions. See PLAN.md § Failure model.
 */
export type GeminiFailure =
  | { kind: 'rate_limit'; retryAfterSeconds: number; quotaId: string; quotaValue?: string }
  | { kind: 'quota_exhausted'; quotaId: string; quotaValue?: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'truncated' }
  | { kind: 'malformed'; raw: string }
  | { kind: 'config'; message: string }
  | { kind: 'http'; status: number; message: string };

export interface GeminiUsage {
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export type GeminiResult =
  | { ok: true; value: unknown; raw: string; usage: GeminiUsage; model: string }
  | { ok: false; failure: GeminiFailure; raw?: string };

interface CallOptions {
  apiKey: string;
  /**
   * Tried in order. A model that is busy, rate-limited or out of its daily
   * allowance hands over to the next — each has its own free allowance.
   */
  models: readonly string[];
  /** Tried once each, only after `models` have all failed twice over. */
  lastResort?: readonly string[];
  prompt: string;
  maxOutputTokens: number;
  /**
   * How hard the model thinks before answering. `high` is the model's own
   * unbounded default, and it is what made a chapter slow: on a busy morning
   * (2026-12-19) gemini-3.6-flash at its default thought past five minutes and
   * never answered, twice; at `medium` it wrote the same quality of story in
   * 84–89s, and the picture plan at `low` took 54s instead of 177s and passed
   * every rule. Off for the pre-flight classifier.
   */
  thinking: ThinkingLevel;
  /**
   * When the model being waited on has not answered by now, the next model in
   * the list starts alongside it and the first answer wins. A model on the free
   * tier fails about half the time — busy, or silent for minutes — and asking
   * strictly one after another turned each silent one into minutes of waiting.
   * Omit to ask one model at a time.
   */
  hedgeAfterMs?: number;
  /**
   * Epoch ms by which this call must have given up. The route's platform
   * limit (300s on Vercel) kills the function outright, and a killed function
   * answers with a bare 504 the client cannot read — losing a finished story.
   * Past the deadline no new model is tried and the per-model timeout shrinks,
   * so the route always lives long enough to answer, draft included.
   */
  deadline?: number;
}

interface JsonCallOptions extends CallOptions {
  schema: unknown;
}

export type GeminiTextResult =
  | { ok: true; text: string; usage: GeminiUsage; model: string }
  | { ok: false; failure: GeminiFailure; raw?: string };

/**
 * Plain prose, no schema. The story pass uses this: a story written into a
 * JSON field under two dozen constraints came back sounding like a form being
 * filled in, so the writing step gets nothing but the brief.
 */
export async function generateText(options: CallOptions): Promise<GeminiTextResult> {
  const result = await call(options, undefined);
  if (!result.ok) return result;
  return { ok: true, text: result.raw, usage: result.usage, model: result.model };
}

export async function generateJson(options: JsonCallOptions): Promise<GeminiResult> {
  const result = await call(options, options.schema);
  if (!result.ok) return result;
  try {
    return { ok: true, value: JSON.parse(result.raw), raw: result.raw, usage: result.usage, model: result.model };
  } catch {
    return { ok: false, failure: { kind: 'malformed', raw: result.raw }, raw: result.raw };
  }
}

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

/**
 * Thinking is spelled differently per generation. Gemini 2.5 takes a token
 * `thinkingBudget`; gemini-3.5-flash-lite rejects `thinkingBudget: 0` with a
 * bare "invalid argument" and wants `thinkingLevel` instead, which every 3.x
 * model accepts. "minimal" measured 0 thinking tokens and ~1s on
 * 3.5-flash-lite. `high` sends nothing: it is the model's own default.
 */
function thinkingConfig(model: string, level: ThinkingLevel) {
  if (level === 'high') return undefined;
  if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: level === 'off' ? 'minimal' : level };
  return { thinkingBudget: level === 'off' ? 0 : level === 'low' ? 1024 : 4096 };
}

type CallResult =
  | { ok: true; raw: string; usage: GeminiUsage; model: string }
  | { ok: false; failure: GeminiFailure; raw?: string };

/**
 * Pause before a second pass over the models that were only busy. "This model
 * is currently experiencing high demand" is Google shedding free-tier load,
 * not a fault in the request. Every attempt — the 503s included — spends one
 * of that model's free daily requests (20 a day on gemini-3.6-flash), so a
 * busy model gets one more try, not a backoff ladder: 4s/12s retries on a
 * single model burned three requests per chapter and still failed.
 */
const BUSY_PAUSE_MS = 20_000;

/**
 * How long one model gets to answer. Under load gemini-3.8-flash took minutes
 * just to say "busy", and a chapter that walked the list twice ran past
 * fifteen minutes. A model that has not answered by now is treated as
 * unavailable for this call — handed over, and not given a second pass. Long
 * enough for a real answer: a full plates response from 3.8 once took 4.3 min
 * for the whole chapter, two calls.
 */
const MODEL_TIMEOUT_MS = 180_000;
const TIMED_OUT = 504;
/** Not worth starting a model with less than this left before the deadline. */
const MIN_ATTEMPT_MS = 15_000;
/**
 * Held back from the main models when a last resort exists. Live, a hung
 * gemini-3.6-flash took 180s and a slow 3.8 the rest, and the request ended
 * "busy" at 280s without Lite ever being asked — Lite answers in seconds.
 */
const LAST_RESORT_RESERVE_MS = 45_000;

const remaining = (deadline?: number) => (deadline === undefined ? Infinity : deadline - Date.now());
const outOfTime = (): GeminiFailure => ({
  kind: 'http',
  status: TIMED_OUT,
  message: 'Ran out of time waiting for a model to answer.',
});

const isBusy = (failure: GeminiFailure) => failure.kind === 'http' && failure.status === 503;
const isOverloaded = (failure: GeminiFailure) =>
  failure.kind === 'http' && (failure.status === 503 || failure.status === TIMED_OUT);

/**
 * Failures about one model's capacity or allowance rather than the request —
 * the next model may well answer. 404 is a model this key cannot reach (2.5
 * models now say "no longer available to new users").
 */
const handsOver = (failure: GeminiFailure) =>
  isOverloaded(failure) ||
  (failure.kind === 'http' && failure.status === 404) ||
  failure.kind === 'rate_limit' ||
  failure.kind === 'quota_exhausted';

/** Never more than this many requests in flight for one call. */
const MAX_IN_FLIGHT = 3;

/**
 * Asks the models in order; the first answer wins and the rest are cancelled.
 * A model that fails hands over at once. A model that is merely slow gets
 * company after `hedgeAfterMs`: the next model starts alongside it. Models that
 * were only busy get one more try after a pause. Models out of allowance are
 * done for the day. Last-resort models start only once every main model has
 * finished failing — or the main models' share of the deadline has run out.
 */
function call(options: CallOptions, schema: unknown): Promise<CallResult> {
  const queue = [...options.models];
  const lastResort = [...(options.lastResort ?? [])];
  const retryBusy: string[] = [];
  const retried = new Set<string>();
  const failures: GeminiFailure[] = [];
  const controllers = new Set<AbortController>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = 0;
  let settled = false;

  // The main models stop short of the deadline so the last resort still gets
  // its turn; without a last resort they may use all of it.
  const mainDeadline =
    options.deadline !== undefined && lastResort.length > 0
      ? options.deadline - LAST_RESORT_RESERVE_MS
      : options.deadline;

  return new Promise<CallResult>((resolve) => {
    const finish = (result: CallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedgeTimer);
      for (const timer of timers) clearTimeout(timer);
      for (const controller of controllers) controller.abort();
      resolve(result);
    };

    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!settled) run();
      }, ms);
      timers.add(timer);
    };

    /** Starts one model. False when there is not enough time left to bother. */
    const launch = (model: string, deadline: number | undefined): boolean => {
      if (remaining(deadline) < MIN_ATTEMPT_MS) {
        failures.push(outOfTime());
        return false;
      }
      const controller = new AbortController();
      controllers.add(controller);
      inFlight++;
      const started = Date.now();
      void callModel({ ...options, deadline }, model, schema, controller.signal).then((result) => {
        controllers.delete(controller);
        inFlight--;
        if (settled) return;
        const seconds = Math.round((Date.now() - started) / 1000);
        if (result.ok) console.info(`[gemini] ${model}: answered in ${seconds}s`);
        if (result.ok || !handsOver(result.failure)) return finish(result);
        console.warn(`[gemini] ${model}: ${describe(result.failure)} after ${seconds}s — trying the next model`);
        failures.push(result.failure);
        if (isBusy(result.failure) && !retried.has(model)) retryBusy.push(model);
        next();
      });
      armHedge();
      return true;
    };

    const armHedge = () => {
      clearTimeout(hedgeTimer);
      if (options.hedgeAfterMs === undefined || queue.length === 0) return;
      hedgeTimer = setTimeout(() => {
        if (settled || inFlight >= MAX_IN_FLIGHT) return;
        while (queue.length > 0) {
          const model = queue.shift()!;
          if (launch(model, mainDeadline)) {
            console.info(`[gemini] no answer after ${Math.round(options.hedgeAfterMs! / 1000)}s — asking ${model} too`);
            return;
          }
        }
      }, options.hedgeAfterMs);
    };

    /** Called whenever an attempt fails: decides what, if anything, to start. */
    const next = () => {
      if (settled) return;
      while (queue.length > 0) {
        if (launch(queue.shift()!, mainDeadline)) return;
      }
      if (retryBusy.length > 0 && remaining(mainDeadline) >= BUSY_PAUSE_MS + MIN_ATTEMPT_MS) {
        const model = retryBusy.shift()!;
        retried.add(model);
        later(BUSY_PAUSE_MS, () => {
          if (!launch(model, mainDeadline)) next();
        });
        return;
      }
      if (inFlight > 0 || timers.size > 0) return;
      while (lastResort.length > 0) {
        if (launch(lastResort.shift()!, options.deadline)) return;
      }
      finish({ ok: false, failure: failures.length > 0 ? mostUseful(failures) : outOfTime() });
    };

    next();
  });
}

/**
 * The failure to show when every model declined. Busy beats the rest because
 * it is the one worth retrying in a few minutes; then a per-minute limit; a
 * spent daily allowance only when that is all there was.
 */
function mostUseful(failures: GeminiFailure[]): GeminiFailure {
  const busy = failures.find(isOverloaded);
  if (busy) return busy;
  const rateLimits = failures.filter((f) => f.kind === 'rate_limit');
  if (rateLimits.length > 0) {
    return rateLimits.reduce((a, b) => (a.retryAfterSeconds <= b.retryAfterSeconds ? a : b));
  }
  return failures.find((f) => f.kind === 'quota_exhausted') ?? failures.at(-1)!;
}

function describe(failure: GeminiFailure): string {
  switch (failure.kind) {
    case 'http':
      return failure.status === 503
        ? 'busy (503)'
        : failure.status === TIMED_OUT
          ? 'no answer in time'
          : `HTTP ${failure.status}`;
    case 'rate_limit':
      return `per-minute limit (${failure.quotaId})`;
    case 'quota_exhausted':
      return `daily allowance spent (${failure.quotaValue ?? '?'} a day)`;
    default:
      return failure.kind;
  }
}

async function callModel(
  { apiKey, prompt, maxOutputTokens, thinking, deadline }: CallOptions,
  model: string,
  schema: unknown,
  /** Aborted when another model has already answered. */
  cancel?: AbortSignal,
): Promise<CallResult> {
  const timeoutMs = Math.min(MODEL_TIMEOUT_MS, Math.max(1, remaining(deadline)));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const thinkingSettings = thinkingConfig(model, thinking);
  const timedOut = (): CallResult => ({
    ok: false,
    failure: { kind: 'http', status: TIMED_OUT, message: `${model} did not answer within ${Math.round(timeoutMs / 1000)}s.` },
  });

  let response: Response;
  try {
    response = await fetch(`${ENDPOINT}/${model}:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          ...(schema ? { responseMimeType: 'application/json', responseSchema: schema } : {}),
          maxOutputTokens,
          ...(thinkingSettings ? { thinkingConfig: thinkingSettings } : {}),
        },
      }),
      signal,
    });
  } catch (cause) {
    if (signal.aborted) return timedOut();
    return {
      ok: false,
      failure: { kind: 'http', status: 0, message: cause instanceof Error ? cause.message : 'Network error' },
    };
  }

  const body = await response.json().catch(() => null);
  if (signal.aborted) return timedOut();

  if (response.status === 429) {
    return { ok: false, failure: classifyQuota(body) };
  }
  if (!response.ok) {
    const message = body?.error?.message ?? `Gemini returned ${response.status}`;
    return { ok: false, failure: { kind: 'http', status: response.status, message } };
  }

  const candidate = body?.candidates?.[0];
  const blockReason = body?.promptFeedback?.blockReason;
  if (blockReason || candidate?.finishReason === 'SAFETY') {
    return { ok: false, failure: { kind: 'blocked', reason: blockReason ?? 'SAFETY' } };
  }
  if (candidate?.finishReason === 'MAX_TOKENS') {
    return { ok: false, failure: { kind: 'truncated' } };
  }

  // Thought summaries, when present, arrive as parts flagged `thought`; they
  // are not the answer.
  const raw: string = (candidate?.content?.parts ?? [])
    .filter((part: { thought?: boolean }) => !part.thought)
    .map((part: { text?: string }) => part.text ?? '')
    .join('');

  const usage: GeminiUsage = {
    promptTokens: body?.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: body?.usageMetadata?.candidatesTokenCount ?? 0,
    thinkingTokens: body?.usageMetadata?.thoughtsTokenCount ?? 0,
  };

  return { ok: true, raw, usage, model };
}

function classifyQuota(body: unknown): GeminiFailure {
  const details = (body as { error?: { details?: unknown[] } })?.error?.details ?? [];

  let quotaId = '';
  let quotaValue: string | undefined;
  let retryAfterSeconds = 30;

  for (const detail of details as Record<string, unknown>[]) {
    const type = String(detail['@type'] ?? '');
    if (type.endsWith('QuotaFailure')) {
      const violation = (detail.violations as Record<string, string>[] | undefined)?.[0];
      quotaId = violation?.quotaId ?? '';
      quotaValue = violation?.quotaValue;
    }
    if (type.endsWith('RetryInfo')) {
      const parsed = Number.parseFloat(String(detail.retryDelay ?? '').replace(/[^0-9.]/g, ''));
      if (Number.isFinite(parsed) && parsed > 0) retryAfterSeconds = Math.ceil(parsed);
    }
  }

  if (/PerDay/i.test(quotaId)) {
    return { kind: 'quota_exhausted', quotaId, quotaValue };
  }
  return { kind: 'rate_limit', retryAfterSeconds, quotaId, quotaValue };
}

/** Maps a failure onto an HTTP status and a sentence the interface can show. */
export function failureResponse(failure: GeminiFailure): { status: number; body: Record<string, unknown> } {
  switch (failure.kind) {
    case 'rate_limit':
      return {
        status: 429,
        body: {
          error: 'rate_limit',
          retryAfterSeconds: failure.retryAfterSeconds,
          message: `Gemini allows ${failure.quotaValue ?? 'a few'} requests a minute on the free tier. Retrying in ${failure.retryAfterSeconds}s.`,
        },
      };
    case 'quota_exhausted':
      return {
        status: 429,
        body: {
          error: 'quota_exhausted',
          message: `The Gemini daily free quota${failure.quotaValue ? ` (${failure.quotaValue} requests a day for this model)` : ''} is used up. It resets at midnight Pacific.`,
        },
      };
    case 'blocked':
      return {
        status: 422,
        body: { error: 'blocked', message: 'Gemini declined to answer this rule. Try rewording it.' },
      };
    case 'truncated':
      return {
        status: 502,
        body: { error: 'truncated', message: 'The response was cut off before it finished.' },
      };
    case 'malformed':
      return {
        status: 502,
        body: { error: 'malformed', message: 'Gemini returned something that could not be read.' },
      };
    case 'config':
      return { status: 500, body: { error: 'config', message: failure.message } };
    case 'http':
      if (failure.status === 503 || failure.status === TIMED_OUT) {
        return {
          status: 503,
          body: {
            error: 'overloaded',
            message:
              "Google's free Gemini servers are too busy right now. This is not your daily allowance running out. Wait a few minutes and try again.",
          },
        };
      }
      return { status: 502, body: { error: 'upstream', message: failure.message } };
  }
}

export function configFailure(cause: unknown): GeminiFailure {
  if (cause instanceof EnvError) return { kind: 'config', message: cause.message };
  return { kind: 'http', status: 0, message: cause instanceof Error ? cause.message : 'Unknown error' };
}
