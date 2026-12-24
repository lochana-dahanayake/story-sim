import { NextResponse } from 'next/server';
import { z } from 'zod';
import { geminiConfig } from '@/lib/env';
import {
  configFailure,
  failureResponse,
  generateJson,
  generateText,
  type GeminiUsage,
} from '@/lib/gemini';
import { platesSchemaFor } from '@/lib/geminiSchema';
import { normaliseChapter } from '@/lib/normalise';
import { buildPlatesPrompt, buildStoryPrompt, parseStory, type ParsedStory } from '@/lib/prompts';
import {
  chapterDigestSchema,
  PAGES,
  platesResponseSchema,
  PREFLIGHT_MODES,
  worldCanonSchema,
  type ChapterResponse,
  type PlatesResponse,
} from '@/lib/types';
import { validateChapter } from '@/lib/validate';

// Two thinking calls, each with one possible retry, each able to walk the
// model fallback list. Hobby allows 300.
export const maxDuration = 300;
/**
 * When the Gemini calls must have given up: early enough to answer before the
 * platform kills the function, since a killed function returns a bare 504 and
 * the finished story with it. Out of time, step 2 fails like a busy model —
 * with the draft — and "try again" starts a fresh 300 seconds on the plates.
 */
const DEADLINE_MARGIN_MS = 20_000;
/**
 * Time the picture plan needs to stand a fair chance: its hedge, plus a
 * second model's answer. At full thinking gemini-3.6-flash once took 147s on
 * the story and did not finish the plan in the 88s left, so that call was
 * spent for nothing. Below this, the story goes straight back as a draft and
 * the client sends it again at once with a full budget.
 */
const PLATES_MIN_BUDGET_MS = 120_000;

/**
 * Measured 2026-12-19 on the free tier, thinking capped: the story took 84–89s
 * on gemini-3.6-flash at `medium`, the picture plan 54s at `low`, both as good
 * as at full thinking. A model still silent well past that is usually one
 * that will not answer for minutes, so the next model is asked alongside it.
 * See lib/gemini.ts.
 */
const STORY_THINKING = 'medium';
const STORY_HEDGE_MS = 100_000;
const PLATES_THINKING = 'low';
const PLATES_HEDGE_MS = 75_000;

const STORY_MAX_OUTPUT_TOKENS = 16_384;
const PLATES_MAX_OUTPUT_TOKENS = 32_768;
const PLATES_ATTEMPTS = 3;

/**
 * A finished story, handed back to the client when step 2 fails and sent
 * again on "try again" — so a busy picture-planning step does not throw away
 * the story and spend more of the day's requests writing a new one.
 */
const draftSchema = z.object({
  /** The model that wrote it, carried through to the stored chapter. */
  model: z.string().min(1),
  story: z.object({
    title: z.string().optional(),
    summary: z.string().min(1),
    heroRole: z.string().min(1),
    plan: z.string().optional(),
    pages: z.array(z.string().min(1)).min(PAGES.min).max(PAGES.max),
  }),
});

type StoryDraft = z.infer<typeof draftSchema>;

const NO_USAGE: GeminiUsage = { promptTokens: 0, outputTokens: 0, thinkingTokens: 0 };

const requestSchema = z
  .object({
    // Wider than the composer's 300: this is pre-flight's restatement, which
    // can run longer than what was typed — and rejecting it here is final.
    rule: z.string().min(1).max(1000),
    chapterNumber: z.number().int().min(1),
    /**
     * Which pipeline to run, decided at pre-flight. Optional so an older client
     * — or a hand-rolled request — still gets the derived world it expects.
     */
    mode: z.enum(PREFLIGHT_MODES).default('rule'),
    styleBible: z.string().optional(),
    worldCanon: worldCanonSchema.optional(),
    chapterDigests: z.array(chapterDigestSchema).optional(),
    /** Present on "try again" after step 2 failed: skip straight to the plates. */
    draft: draftSchema.optional(),
  })
  .refine((body) => body.chapterNumber === 1 || (body.styleBible && body.worldCanon), {
    message: 'Chapter 2 and later need the frozen styleBible and the prior worldCanon.',
  });

type Input = z.infer<typeof requestSchema>;
type Config = ReturnType<typeof geminiConfig>;

/**
 * A chapter is two calls. The story is written first, as prose, with nothing to
 * satisfy but a page count; then the plates and the world record are built from
 * it as JSON. Each step has its own single retry, so a structural fault in step
 * 2 is repaired without rewriting the story. See lib/prompts.ts.
 */
export async function POST(request: Request) {
  const parsedRequest = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsedRequest.success) {
    return NextResponse.json(
      { error: 'bad_request', message: parsedRequest.error.issues[0]?.message ?? 'Invalid request.' },
      { status: 400 },
    );
  }
  const input = parsedRequest.data;
  const deadline = Date.now() + maxDuration * 1000 - DEADLINE_MARGIN_MS;

  let config: Config;
  try {
    config = geminiConfig();
  } catch (cause) {
    const { status, body } = failureResponse(configFailure(cause));
    return NextResponse.json(body, { status });
  }

  if (input.draft) {
    return buildPlatesSafely(input, config, input.draft, NO_USAGE, deadline);
  }

  let written: Awaited<ReturnType<typeof writeStory>>;
  try {
    written = await writeStory(input, config, deadline);
  } catch (cause) {
    console.error('[chapter] story step threw', cause);
    return NextResponse.json(
      { error: 'upstream', message: cause instanceof Error ? cause.message : 'The story step failed.' },
      { status: 500 },
    );
  }
  if (!written.ok) return written.response;

  const draft: StoryDraft = { story: written.story, model: written.model };
  if (deadline - Date.now() < PLATES_MIN_BUDGET_MS) {
    // Not a failure: the story is done and the plan gets its own request.
    return NextResponse.json({ continue: true, draft }, { status: 202 });
  }

  // Each call walks the model list from the top rather than staying on
  // whichever model wrote the story: a fallback can take minutes per call
  // (gemini-3.8-flash: 65s for one sentence), and the main model is often
  // free again by the time step 2 starts.
  return buildPlatesSafely(input, config, draft, written.usage, deadline);
}

/**
 * Step 2 with the story held safe. Anything that throws in here — repair,
 * validation, a shape the schema let through — used to escape as a bare 500
 * with the finished story inside it. Now it fails like any other step 2
 * failure: with the draft, so "try again" redoes only the plates.
 */
async function buildPlatesSafely(...args: Parameters<typeof buildPlates>) {
  try {
    return await buildPlates(...args);
  } catch (cause) {
    console.error('[chapter] plates step threw', cause);
    return NextResponse.json(
      {
        error: 'upstream',
        message: cause instanceof Error ? cause.message : 'The picture plan failed.',
        draft: args[2],
      },
      { status: 500 },
    );
  }
}

async function writeStory(
  input: Input,
  config: Config,
  deadline: number,
): Promise<
  { ok: true; story: ParsedStory; usage: GeminiUsage; model: string } | { ok: false; response: NextResponse }
> {
  const first = input.chapterNumber === 1;
  let problems: string[] = [];
  let lastRaw = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await generateText({
      apiKey: config.apiKey,
      models: config.chapterModels,
      lastResort: config.lastResortModels,
      prompt: buildStoryPrompt({ ...input, problems: attempt === 1 ? undefined : problems }),
      maxOutputTokens: STORY_MAX_OUTPUT_TOKENS,
      thinking: STORY_THINKING,
      hedgeAfterMs: STORY_HEDGE_MS,
      deadline,
    });

    if (!result.ok) {
      // Quota and safety failures do not improve on a retry.
      if (result.failure.kind === 'truncated' && attempt === 1) {
        problems = ['The previous response was cut off. Keep every page shorter.'];
        continue;
      }
      const { status, body } = failureResponse(result.failure);
      return { ok: false, response: NextResponse.json(body, { status }) };
    }

    lastRaw = result.text;
    const parsed = parseStory(result.text, { first });
    if (parsed.ok) return { ok: true, story: parsed.story, usage: result.usage, model: result.model };
    problems = parsed.problems;
  }

  return {
    ok: false,
    response: NextResponse.json(
      {
        error: 'invalid_story',
        message: 'The story came back in a shape the app could not use, twice.',
        violations: problems,
        raw: lastRaw,
      },
      { status: 422 },
    ),
  };
}

/**
 * A rejected picture plan, on one line. Thresholds are calibrated against live
 * output, and a plan the main model took three minutes to write was thrown
 * away with no record of which rule it broke.
 */
function logRejected(attempt: number, model: string, violations: string[]) {
  console.warn(
    `[chapter] plates attempt ${attempt} from ${model} rejected (${violations.length}): ${violations
      .slice(0, 8)
      .map((v) => v.slice(0, 200))
      .join(' | ')}`,
  );
}

/** Joins the story pass's prose onto step 2's plates. Text comes from the story, always. */
function mergeChapter(plates: PlatesResponse, story: ParsedStory, first: boolean): ChapterResponse {
  const byIndex = new Map(plates.pages.map((p) => [p.index, p]));
  const pages = story.pages.map((text, i) => {
    const plate = byIndex.get(i + 1);
    return plate
      ? { ...plate, text }
      : // A missing plate keeps its text and fails rules 3 and 13 with a
        // message naming the page, which is what the retry needs.
        { index: i + 1, text, derivedFrom: '', shotType: 'medium' as const, imagePrompt: '', entityRefs: [], altText: '' };
  });
  return {
    ...plates,
    pages,
    summary: story.summary,
    plan: story.plan,
    ...(first ? { worldTitle: story.title ?? '' } : {}),
  };
}

/**
 * Every failure here carries `draft` — the finished story — so the client can
 * send it back on "try again" and only this step runs again.
 */
async function buildPlates(
  input: Input,
  config: Config,
  draft: StoryDraft,
  storyUsage: GeminiUsage,
  deadline: number,
) {
  const first = input.chapterNumber === 1;
  const { story } = draft;
  const schema = platesSchemaFor(input.chapterNumber);
  let lastViolations: string[] = [];
  let lastRaw = '';

  // Three attempts, not two: a fallback model answers in seconds but follows
  // the brief loosely, and each retry carries the exact faults to fix.
  for (let attempt = 1; attempt <= PLATES_ATTEMPTS; attempt++) {
    const result = await generateJson({
      apiKey: config.apiKey,
      models: config.chapterModels,
      lastResort: config.lastResortModels,
      prompt: buildPlatesPrompt({ ...input, story, violations: attempt === 1 ? undefined : lastViolations }),
      schema,
      maxOutputTokens: PLATES_MAX_OUTPUT_TOKENS,
      thinking: PLATES_THINKING,
      hedgeAfterMs: PLATES_HEDGE_MS,
      deadline,
    });

    if (!result.ok) {
      if (result.failure.kind === 'malformed' || result.failure.kind === 'truncated') {
        lastViolations = [
          result.failure.kind === 'truncated'
            ? 'The previous response was cut off. Be more concise so the whole response fits.'
            : 'The previous response was not valid JSON.',
        ];
        lastRaw = result.raw ?? '';
        if (attempt < PLATES_ATTEMPTS) continue;
      }
      const { status, body } = failureResponse(result.failure);
      return NextResponse.json({ ...body, raw: lastRaw || undefined, draft }, { status });
    }

    lastRaw = result.raw;

    const parsed = platesResponseSchema.safeParse(result.value);
    if (!parsed.success) {
      lastViolations = parsed.error.issues.map((issue) => `Shape: ${issue.path.join('.')} — ${issue.message}`);
      logRejected(attempt, result.model, lastViolations);
      continue;
    }

    // Chapter 2+ has no styleBible field in its schema; `transitionNote` comes
    // back as an empty string when there is nothing to say.
    const plates: PlatesResponse = {
      ...parsed.data,
      transitionNote: parsed.data.transitionNote?.trim() || undefined,
    };
    const { chapter, report } = normaliseChapter(mergeChapter(plates, story, first), input.rule, {
      chapterNumber: input.chapterNumber,
      priorCanon: input.worldCanon,
    });
    if (report.repairs.length > 0) console.info(`[chapter] repaired: ${report.repairs.join('; ')}`);
    // Taking somebody out of a picture changes what is drawn, so it is on record.
    if (report.droppedPeople.length > 0) {
      console.info(
        `[chapter] left out of pictures: ${report.droppedPeople.map((d) => `${d.name} (page ${d.pageIndex})`).join(', ')}`,
      );
    }
    const violations = validateChapter(chapter, {
      chapterNumber: input.chapterNumber,
      priorCanon: input.worldCanon,
      mode: input.mode,
      worldStyleBible: input.styleBible,
    });

    if (violations.length === 0) {
      return NextResponse.json({
        chapter,
        models: { story: draft.model, plates: result.model },
        usage: {
          story: storyUsage,
          plates: result.usage,
        },
        attempts: attempt,
        strippedTokens: report.strippedTokens,
      });
    }

    lastViolations = violations;
    logRejected(attempt, result.model, violations);
  }

  return NextResponse.json(
    {
      error: 'invalid_chapter',
      message: 'The picture plan came back with mistakes three times. Your story is kept — try again to redo only the pictures plan.',
      violations: lastViolations,
      raw: lastRaw,
      draft,
    },
    { status: 422 },
  );
}
