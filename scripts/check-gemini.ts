/**
 * Every model-walk path in lib/gemini.ts against a fake fetch: hand-over on
 * busy, the hedge when a model is silent, cancellation of the loser, the last
 * resort, and the deadline. Costs no requests.
 *
 *   npm run check:gemini
 */
import { generateText, type ThinkingLevel } from '../lib/gemini';

type Behaviour = { after: number } & ({ answer: string } | { status: number } | { hang: true });

let script: Record<string, Behaviour> = {};
let calls: { model: string; at: number; thinking: unknown }[] = [];
let aborted: string[] = [];
let t0 = 0;

globalThis.fetch = (async (url: string, init: RequestInit) => {
  const model = String(url).match(/models\/([^:]+):/)![1];
  const body = JSON.parse(String(init.body));
  calls.push({ model, at: Date.now() - t0, thinking: body.generationConfig.thinkingConfig });
  const behaviour = script[model] ?? { after: 0, status: 404 };
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      if ('hang' in behaviour) return;
      if ('answer' in behaviour) {
        resolve(
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: behaviour.answer }] }, finishReason: 'STOP' }] }),
            { status: 200 },
          ),
        );
      } else {
        resolve(new Response(JSON.stringify({ error: { message: 'busy' } }), { status: behaviour.status }));
      }
    }, behaviour.after);
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      aborted.push(model);
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
}) as typeof fetch;

let failed = 0;
function expect(name: string, ok: boolean, detail: unknown) {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
}

async function run(
  behaviours: Record<string, Behaviour>,
  opts: { hedgeAfterMs?: number; lastResort?: string[]; deadlineMs?: number; thinking?: ThinkingLevel } = {},
) {
  script = behaviours;
  calls = [];
  aborted = [];
  t0 = Date.now();
  const result = await generateText({
    apiKey: 'test',
    models: ['main', 'second', 'third'],
    lastResort: opts.lastResort,
    prompt: 'p',
    maxOutputTokens: 10,
    thinking: opts.thinking ?? 'medium',
    hedgeAfterMs: opts.hedgeAfterMs,
    deadline: opts.deadlineMs === undefined ? undefined : Date.now() + opts.deadlineMs,
  });
  // Let cancelled fetches settle so `aborted` is complete.
  await new Promise((r) => setTimeout(r, 20));
  return { result, elapsed: Date.now() - t0 };
}

async function main() {
// AbortSignal.timeout does not hold the process open; a real server does.
setInterval(() => {}, 1000);
const quiet = console.info;
console.info = () => {};
console.warn = () => {};

{
  const { result } = await run({ main: { after: 10, answer: 'A' } });
  expect('first model answers: one request', result.ok && result.text === 'A' && calls.length === 1, calls);
}
{
  const { result } = await run({ main: { after: 10, status: 503 }, second: { after: 10, answer: 'B' } });
  expect('busy hands over at once', result.ok && result.model === 'second' && calls.length === 2, calls);
}
{
  const { result, elapsed } = await run(
    { main: { after: 0, hang: true }, second: { after: 30, answer: 'B' } },
    { hedgeAfterMs: 50 },
  );
  expect('a silent model gets company after the hedge', result.ok && result.model === 'second', result);
  expect('…which starts at the hedge, not before', calls[1]?.at >= 45 && elapsed < 200, { calls, elapsed });
  expect('…and the silent one is cancelled', aborted.includes('main'), aborted);
}
{
  const { result } = await run(
    { main: { after: 80, answer: 'A' }, second: { after: 500, answer: 'B' } },
    { hedgeAfterMs: 50 },
  );
  expect('the first answer wins even if it was the first asked', result.ok && result.model === 'main', result);
  expect('…and the hedge is cancelled', aborted.includes('second') && !aborted.includes('main'), aborted);
}
{
  await run({ main: { after: 0, hang: true }, second: { after: 0, hang: true }, third: { after: 0, hang: true } }, {
    hedgeAfterMs: 20,
    deadlineMs: 16_500,
  });
  const inFlight = new Set(calls.map((c) => c.model)).size;
  expect('never more than three in flight; all three asked', inFlight === 3 && calls.length === 3, calls);
}
{
  const { result } = await run({ main: { after: 0, answer: 'A' } }, { hedgeAfterMs: 10_000 });
  expect('no hedge request when the first answers in time', result.ok && calls.length === 1, calls);
}
{
  // 60s deadline with a last resort leaves the main models 15s: no room for a
  // busy retry after the 20s pause, so the last resort goes next.
  const { result } = await run(
    { main: { after: 5, status: 503 }, second: { after: 5, status: 503 }, third: { after: 5, status: 429 }, lite: { after: 5, answer: 'L' } },
    { lastResort: ['lite'], deadlineMs: 60_000 },
  );
  expect('last resort answers once every main model has failed', result.ok && result.model === 'lite', { result, calls });
}
{
  const { result } = await run(
    { main: { after: 5, answer: 'A' }, lite: { after: 1, answer: 'L' } },
    { lastResort: ['lite'], hedgeAfterMs: 1 },
  );
  expect('the hedge never reaches the last resort', result.ok && result.model === 'main' && !calls.some((c) => c.model === 'lite'), calls);
}
{
  const { result } = await run({ main: { after: 5, status: 400 } });
  expect('a request fault is returned, not handed over', !result.ok && calls.length === 1, { result, calls });
}
{
  await run({ main: { after: 0, answer: 'A' } }, { thinking: 'low' });
  const low = calls[0].thinking;
  await run({ main: { after: 0, answer: 'A' } }, { thinking: 'high' });
  const high = calls[0].thinking;
  expect(
    'thinking level is sent; high sends the model default',
    JSON.stringify(low) === '{"thinkingBudget":1024}' && high === undefined,
    { low, high },
  );
}

console.info = quiet;
if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll model-walk checks pass.');
process.exit(0);
}

void main();
