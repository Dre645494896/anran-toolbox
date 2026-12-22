import { readSse } from './sse.mjs';

const ENDPOINT = 'https://api.muzeai.top/v1/chat/completions';

export function createModelWarmup({ key, model = 'gpt-6-luna', fetchUpstream = fetch, cooldown = 300_000, timeout = 8_000 } = {}) {
  let active, last = -Infinity;
  const yieldToUser = () => active?.abort();
  function start() {
    if (!key || active || performance.now() - last < cooldown) return;
    last = performance.now();
    const controller = new AbortController();
    active = controller;
    const timer = setTimeout(() => controller.abort(), timeout);
    timer.unref?.();
    void (async () => {
      try {
        const res = await fetchUpstream(ENDPOINT, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Reply only OK.' }] }),
        });
        if (!res.ok || !res.body || !/^text\/event-stream\b/i.test(res.headers.get('content-type') || '')) {
          void res.body?.cancel().catch(() => {});
          return;
        }
        for await (const frame of readSse(res.body)) {
          if (frame.data === '[DONE]' || JSON.parse(frame.data).choices?.[0]?.delta?.content) break;
        }
      } catch { /* A preview never blocks or changes an actual request. */ }
      finally { clearTimeout(timer); controller.abort(); if (active === controller) active = undefined; }
    })();
  }
  return { start, yieldToUser };
}
