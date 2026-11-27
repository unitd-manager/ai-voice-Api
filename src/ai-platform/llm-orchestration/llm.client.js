import { env } from '../../core/config/env.js';
import { AppError } from '../../core/errors/app-error.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 30000;

const endpoint = () => `${env.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`;

function assertConfigured() {
  if (!env.LLM_BASE_URL || !env.LLM_API_KEY) {
    throw new AppError(503, 'PROVIDER_NOT_CONFIGURED', 'LLM provider is not configured');
  }
}

// Read the provider's error body safely (mocks may not implement .text()).
async function readBody(res) {
  try {
    return typeof res.text === 'function' ? (await res.text()).slice(0, 500) : '';
  } catch {
    return '';
  }
}

// Network errors, timeouts, 429 and 5xx are worth retrying on the same model.
const isTransient = (e) => e?.retry === true || /abort|timeout|fetch/i.test(e?.message ?? '');

/**
 * Tries each model in order. Per model: retries transient failures (429/5xx/timeouts)
 * with exponential backoff. Permanent failures (404 bad model, 400, 401...) skip
 * straight to the next model, so the fallback model actually gets used.
 */
async function runWithFallback({ models, buildBody, parse, fetchImpl, sleepImpl }) {
  const url = endpoint();
  let lastErr;

  for (const model of models) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          body: JSON.stringify(buildBody(model)),
        });

        if (res.status === 429 || res.status >= 500) {
          throw Object.assign(new Error(`llm_${res.status}`), { retry: true });
        }

        if (!res.ok) {
          const body = await readBody(res);
          console.error('LLM request failed', { status: res.status, model, url, body });
          throw new AppError(502, 'PROVIDER_ERROR', `LLM error (${res.status})`);
        }

        return parse(await res.json(), model);
      } catch (e) {
        lastErr = e;
        if (!isTransient(e)) break; // permanent error: try the next model
        if (attempt < MAX_ATTEMPTS - 1) await sleepImpl(300 * 2 ** attempt);
      }
    }
  }

  throw lastErr ?? new AppError(502, 'PROVIDER_ERROR', 'LLM unavailable');
}

// OpenAI-compatible chat call that returns JSON content.
export async function chatJson({ system, user, maxTokens = 800, fetchImpl = fetch, sleepImpl = sleep }) {
  assertConfigured();
  const models = [env.LLM_MODEL, env.LLM_FALLBACK_MODEL].filter((m, i, a) => m && a.indexOf(m) === i);

  return runWithFallback({
    models,
    fetchImpl,
    sleepImpl,
    buildBody: (model) => ({
      model,
      max_tokens: maxTokens,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    parse: (j, model) => ({
      content: j.choices?.[0]?.message?.content ?? '',
      tokens: j.usage?.total_tokens ?? 0,
      model,
    }),
  });
}

// General chat completion (optionally with function tools).
// `model` overrides env.LLM_MODEL (e.g. an agent version's saved model).
export async function chat({
  messages,
  tools,
  model,
  maxTokens = 500,
  temperature = 0.3,
  fetchImpl = fetch,
  sleepImpl = sleep,
}) {
  assertConfigured();
  const models = [model ?? env.LLM_MODEL, env.LLM_FALLBACK_MODEL].filter((m, i, a) => m && a.indexOf(m) === i);

  return runWithFallback({
    models,
    fetchImpl,
    sleepImpl,
    buildBody: (m) => ({
      model: m,
      messages,
      max_tokens: maxTokens,
      temperature,
      ...(tools?.length ? { tools: tools.map((f) => ({ type: 'function', function: f })) } : {}),
    }),
    parse: (j, m) => {
      const msg = j.choices?.[0]?.message;
      if (!msg) throw new AppError(502, 'PROVIDER_ERROR', 'Empty LLM response');
      return { message: msg, tokens: j.usage?.total_tokens ?? 0, model: m };
    },
  });
}