'use strict';

const { Transform } = require('stream');

const PACKET = 188, CLOCK = 90000, WRAP = 2 ** 33;
const wrap = value => (value % WRAP + WRAP) % WRAP;
const distance = value => wrap(value + WRAP / 2) - WRAP / 2;

// MPEG-TS carries a 33-bit clock split across five bytes with marker bits.
// Keep the PES flags, PTS-DTS spacing and PCR extension intact.
function timestamp(b, i, offset) {
  const time = (b[i] & 14) * 2 ** 29 + b[i + 1] * 2 ** 22 + (b[i + 2] >> 1) * 32768 +
    b[i + 3] * 128 + (b[i + 4] >> 1);
  if (offset) {
    const t = wrap(time + offset);
    b[i] = (b[i] & 0xf1) | (Math.floor(t / 2 ** 30) << 1);
    b[i + 1] = t >>> 22;
    b[i + 2] = ((t >>> 15) << 1) | 1;
    b[i + 3] = t >>> 7;
    b[i + 4] = (t << 1) | 1;
  }
  return time;
}

function packet(b, i, offset) {
  const flags = b[i + 3];
  if (b[i] !== 0x47 || b[i + 1] & 0x80 || flags & 0xc0) return;
  const end = i + PACKET;
  let pos = i + 4;
  if (flags & 0x20) {
    pos += 1 + b[i + 4];
    if (pos > end) return;
    if (offset && b[i + 4] >= 7 && b[i + 5] & 0x10) {
      const base = b.readUInt32BE(i + 6) * 2 + (b[i + 10] >> 7);
      const next = wrap(base + offset);
      b.writeUInt32BE(Math.floor(next / 2), i + 6);
      b[i + 10] = (b[i + 10] & 127) | ((next & 1) << 7);
    }
  }
  if (!(flags & 0x10) || !(b[i + 1] & 0x40) || pos + 14 > end ||
      b.readUIntBE(pos, 3) !== 1 || (b[pos + 6] & 0xc0) !== 0x80) return;
  const kind = b[pos + 7] >> 6;
  if (kind < 2 || b[pos + 8] < (kind === 3 ? 10 : 5) || (kind === 3 && pos + 19 > end)) return;
  const pts = timestamp(b, pos + 9, offset);
  const dts = kind === 3 ? timestamp(b, pos + 14, offset) : pts;
  if ((b[pos + 3] & 0xf0) === 0xe0) return dts;
}

// Derive offsets in playback order, never in speculative download order.
// Delay only the prefix until a video PES arrives. Unknown framing passes through.
function liveTimeline(part, stats) {
  let tail = Buffer.alloc(0), scanned = 0, offset = part.clock.offset;
  return new Transform({
    transform(chunk, encoding, done) {
      if (offset === 0) return done(null, chunk);
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const end = data.length - data.length % PACKET;
      if (offset === undefined) {
        for (; scanned < end; scanned += PACKET) {
          if (data[scanned] !== 0x47 || scanned >= 256 * 1024) { offset = 0; break; }
          const dts = packet(data, scanned, 0);
          if (dts === undefined) continue;
          stats.anchored++;
          const prev = part.previous;
          offset = prev?.nextDts === undefined ? 0 : prev.offset;
          if (prev?.nextDts !== undefined) {
            const gap = distance(prev.nextDts - dts - offset);
            if (Math.abs(gap) >= 2 * CLOCK) {
              offset = distance(offset + gap);
              stats.corrections++;
            }
          }
          part.clock.offset = offset;
          part.clock.nextDts = wrap(dts + offset + Math.round(part.duration * CLOCK));
          break;
        }
        if (offset === undefined) { tail = data; return done(); }
        if (!offset) { tail = Buffer.alloc(0); return done(null, data); }
      }
      for (let i = 0; i < end; i += PACKET) packet(data, i, offset);
      tail = data.subarray(end);
      done(null, data.subarray(0, end));
    },
    flush(done) { done(null, tail); },
  });
}

module.exports = { liveTimeline };
