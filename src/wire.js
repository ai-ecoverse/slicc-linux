const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const NOTHING = new Uint8Array(0);
export const MESSAGE_MAX = 32 * 1024 * 1024;
const LENGTHS = 8;

export function pack(head, body = NOTHING) {
  const text = encoder.encode(JSON.stringify(head));
  const out = new Uint8Array(LENGTHS + text.length + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, text.length);
  view.setUint32(4, body.length);
  out.set(text, LENGTHS);
  out.set(body, LENGTHS + text.length);
  return out;
}

function joined(chunks, size) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export function unpacker(max = MESSAGE_MAX) {
  let chunks = [];
  let have = 0;
  let need = LENGTHS;
  return (bytes) => {
    chunks.push(bytes);
    have += bytes.length;
    const out = [];
    if (have < need) return out;
    let rest = joined(chunks, have);
    for (;;) {
      need = LENGTHS;
      if (rest.length < need) break;
      const view = new DataView(rest.buffer, rest.byteOffset);
      const text = LENGTHS + view.getUint32(0);
      need = text + view.getUint32(4);
      if (need > max) throw new Error('a message is too long');
      if (rest.length < need) break;
      out.push({
        head: JSON.parse(decoder.decode(rest.subarray(LENGTHS, text))),
        body: rest.slice(text, need),
      });
      rest = rest.subarray(need);
    }
    chunks = [rest];
    have = rest.length;
    return out;
  };
}
