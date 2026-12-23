export const maxRecordBytes = 4 * 1024 * 1024;

export async function* jsonLines(stream, { offset = 0, partial = null } = {}) {
  let buf = Buffer.alloc(0);
  let pos = offset;
  for await (const chunk of stream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let nl;
    while ((nl = buf.indexOf(0x0a)) !== -1) {
      const lineBuf = buf.subarray(0, nl + 1);
      buf = buf.subarray(nl + 1);
      const start = pos;
      pos += lineBuf.length;
      const text = lineBuf.toString('utf8').trim();
      if (!text) continue;
      try {
        yield { start, end: pos, value: JSON.parse(text) };
      } catch {
        // Skip malformed line without corrupting stream offsets
      }
    }
    if (buf.length > maxRecordBytes) {
      throw Object.assign(new Error('单行 JSONL 超过安全读取上限。'), { code: 'LINE_TOO_LARGE' });
    }
  }
  if (buf.length > 0) {
    const text = buf.toString('utf8').trim();
    if (text) {
      try {
        yield { start: pos, end: pos + buf.length, value: JSON.parse(text) };
      } catch {
        partial?.();
      }
    }
  }
}
