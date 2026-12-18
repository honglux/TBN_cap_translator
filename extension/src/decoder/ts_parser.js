// MPEG-TS → PES → Annex-B NAL → SEI (ATSC A/53 "GA94") → CEA-608 byte pairs.
// A line-for-line port of the verified Python reader tools/cc_probe.py, so that both produce the same
// pairs for the same segment (Probe P8). PTS values are kept as plain numbers: a 33-bit value does not
// survive JS 32-bit shifts.

const SYNC = 0x47;

/** One entry per 188-byte packet with a payload: { pid, startsUnit, payload }. */
export function tsPackets(data) {
  const packets = [];
  for (let pos = 0; pos + 187 < data.length; pos += 188) {
    if (data[pos] !== SYNC) continue;
    const pid = ((data[pos + 1] & 0x1f) << 8) | data[pos + 2];
    const startsUnit = (data[pos + 1] & 0x40) !== 0;
    let offset = pos + 4;
    if (data[pos + 3] & 0x20) offset += 1 + data[pos + 4]; // adaptation field
    if (data[pos + 3] & 0x10 && offset < pos + 188) {
      packets.push({ pid, startsUnit, payload: data.subarray(offset, pos + 188) });
    }
  }
  return packets;
}

/** PTS of a PES header (90 kHz), or null when the packet carries none. Exact for all 33 bits. */
export function readPts(pesHeader) {
  if (!(pesHeader[7] & 0x80)) return null; // PTS_DTS_flags: no PTS
  const p = pesHeader;
  return ((p[9] >> 1) & 0x07) * 0x40000000 + p[10] * 0x400000 + (p[11] >> 1) * 0x8000 + p[12] * 0x80 + (p[13] >> 1);
}

/** Elementary-stream chunks of one PID, one per PES packet, each with that packet's PTS. */
export function pesUnits(data, pid) {
  const units = [];
  let pts = null;
  let chunk = null;
  for (const packet of tsPackets(data)) {
    if (packet.pid !== pid) continue;
    const payload = packet.payload;
    if (packet.startsUnit && payload.length >= 9 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1) {
      if (chunk) units.push({ pts, stream: chunk });
      pts = payload.length >= 14 ? readPts(payload) : null;
      chunk = payload.subarray(9 + payload[8]);
    } else if (chunk) {
      const merged = new Uint8Array(chunk.length + payload.length);
      merged.set(chunk, 0);
      merged.set(payload, chunk.length);
      chunk = merged;
    }
  }
  if (chunk) units.push({ pts, stream: chunk });
  return units;
}

/** NAL units of an Annex-B byte stream, without start codes and trailing zero bytes. */
export function annexbNals(stream) {
  const positions = [];
  for (let idx = stream.indexOf(0, 0); idx >= 0; ) {
    if (idx + 2 < stream.length && stream[idx + 1] === 0 && stream[idx + 2] === 1) positions.push(idx + 3);
    idx = stream.indexOf(0, idx + 1);
  }
  const nals = [];
  for (let n = 0; n < positions.length; n++) {
    const start = positions[n];
    const end = n + 1 < positions.length ? positions[n + 1] - 3 : stream.length;
    let stop = end;
    while (stop > start && stream[stop - 1] === 0) stop--;
    while (stop > start && stream[stop - 1] === 0xff) stop--;
    if (stop > start) nals.push(stream.subarray(start, stop));
  }
  return nals;
}

/** Remove the emulation-prevention bytes (0x03) an H.264 stream carries after two zero bytes. */
export function unescapeRbsp(data) {
  if (data.indexOf(3, 0) < 0) return data;
  const out = new Uint8Array(data.length);
  let outLength = 0;
  let zeros = 0;
  for (let n = 0; n < data.length; n++) {
    const byte = data[n];
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    out[outLength++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, outLength);
}

/** SEI messages of an unescaped SEI NAL: { type, payload }. */
export function seiMessages(rbsp) {
  const messages = [];
  let pos = 1; // NAL header
  const end = rbsp.length;
  while (pos < end && rbsp[pos] !== 0x80) {
    let type = 0;
    while (pos < end && rbsp[pos] === 0xff) {
      type += 255;
      pos++;
    }
    if (pos >= end) break;
    type += rbsp[pos++];
    let size = 0;
    while (pos < end && rbsp[pos] === 0xff) {
      size += 255;
      pos++;
    }
    if (pos >= end) break;
    size += rbsp[pos++];
    messages.push({ type, payload: rbsp.subarray(pos, pos + size) });
    pos += size;
  }
  return messages;
}

/**
 * ATSC A/53 cc_data of a "GA94" SEI payload (user data type 0x03):
 *   'GA94' type(0x03) cc_count em-data [cc_valid|cc_type, cc1, cc2] * cc_count
 * On air the flags byte is 0xFC / 0xFD / 0xFE / 0xFF (valid, cc_type 0-3) or 0xFA (not valid).
 * Only valid field-1 pairs are returned: CC1 lives in field 1.
 */
export function ccPairsFromT35(payload) {
  let index = -1;
  for (let n = 0; n + 3 < payload.length; n++) {
    if (payload[n] === 0x47 && payload[n + 1] === 0x41 && payload[n + 2] === 0x39 && payload[n + 3] === 0x34) {
      index = n;
      break;
    }
  }
  if (index < 0 || index + 7 >= payload.length || payload[index + 4] !== 0x03) return [];
  const count = payload[index + 5] & 0x1f;
  const pairs = [];
  let pos = index + 7;
  for (let n = 0; n < count; n++) {
    if (pos + 3 > payload.length) break;
    const flags = payload[pos];
    if (flags & 0x04 && (flags & 0x03) === 0) pairs.push([payload[pos + 1], payload[pos + 2]]);
    pos += 3;
  }
  return pairs;
}

const NAL_SLICE = 1;
const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;

/** PIDs that carry H.264 video (a slice, IDR slice or SPS NAL). */
export function videoPids(data) {
  const found = new Set();
  for (const pid of new Set(tsPackets(data).map((packet) => packet.pid))) {
    if (pid < 0x20 || found.has(pid)) continue; // PAT / CAT / SDT ... never carry video
    for (const unit of pesUnits(data, pid)) {
      for (const nal of annexbNals(unit.stream)) {
        const type = nal[0] & 0x1f;
        if (type === NAL_SLICE || type === NAL_IDR || type === NAL_SPS) {
          found.add(pid);
          break;
        }
      }
      if (found.has(pid)) break;
    }
  }
  return found;
}

/** [{ pts, pairs }] for every PES packet of the video PID that carries captions. */
export function extractCc(data, pid) {
  const units = [];
  for (const unit of pesUnits(data, pid)) {
    const pairs = [];
    for (const nal of annexbNals(unit.stream)) {
      if ((nal[0] & 0x1f) !== NAL_SEI) continue;
      for (const message of seiMessages(unescapeRbsp(nal))) {
        if (message.type === 4) pairs.push(...ccPairsFromT35(message.payload)); // user_data_registered_itu_t_t35
      }
    }
    if (pairs.length) units.push({ pts: unit.pts, pairs });
  }
  return units;
}
