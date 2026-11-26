// Decode SSE incrementally, including UTF-8 characters and lines split across chunks.
export async function* readSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', data = [], event = 'message';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let end;
      while ((end = buffer.search(/\r\n|\n|\r(?!$)/)) >= 0 || (done && buffer.endsWith('\r') && (end = buffer.length - 1) >= 0)) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1));
        if (!line) {
          const frame = data.length && { event, data: data.join('\n') };
          data = [];
          event = 'message';
          if (frame) yield frame;
        } else {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const content = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(content);
          if (field === 'event') event = content;
        }
      }
      if (buffer.length > 1_000_000 || data.length > 10_000) throw new Error('Oversize SSE frame');
      if (done) return;
    }
  } finally {
    // Do not wait on a remote stream that remains open after its terminal marker.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
