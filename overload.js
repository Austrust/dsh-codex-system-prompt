import { setTimeout as pause } from 'node:timers/promises'

// Only inspect pre-output frames. Keep the original body untouched for pi-ai.
async function earlyOverload(response) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return false
  const reader = response.clone().body.getReader()
  const decoder = new TextDecoder()
  let pending = '', bytes = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if ((bytes += value?.length ?? 0) > 256 * 1024) return false
      pending += done ? '\n' : decoder.decode(value, {stream:true})
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const e = JSON.parse(line.slice(5))
        if (e.response?.output?.length || e.delta || e.item?.content?.length) return false
        if (['error','response.failed','response.error','response.incomplete'].includes(e.type)) {
          const failure = e.error ?? e.response?.error ?? e
          return /^(server_is_overloaded|server_overloaded|model_overloaded|overloaded_error)$/.test(failure.code) ||
            /^Our servers are currently overloaded\b/i.test(failure.message ?? '')
        }
        if (e.type === 'response.output_item.added' && ['reasoning','message'].includes(e.item?.type)) continue
        if (e.type === 'response.content_part.added' && e.part?.type === 'output_text' && !e.part.text) continue
        if (!/^(response\.(created|queued|in_progress|metadata|processing|keep_alive)|ping|keepalive|codex\.rate_limits|rate_limits\.updated)$/.test(e.type)) return false
      }
      if (done) return false
    }
  } catch { return false }
  finally { void reader.cancel().catch(()=>{}) }
}

export async function guardedFetch(fetcher, url, init, signal, wait = pause) {
  const start = performance.now()
  const response = await fetcher(url, init)
  if (response.headers?.has('retry-after') || performance.now()-start >= 90000 || !await earlyOverload(response) || performance.now()-start >= 90000) return response
  const abort = signal && init.signal ? AbortSignal.any([signal,init.signal]) : signal ?? init.signal
  void response.body.cancel().catch(()=>{})
  await wait(2500, undefined, {signal:abort})
  abort?.throwIfAborted()
  return fetcher(url, init)
}
