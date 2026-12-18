// Module Web Worker: MPEG-TS + CEA-608 decoding away from the player's thread (contract §2).
import { StreamCueDecoder } from "./cea608_decoder.js";

const decoder = new StreamCueDecoder();

self.onmessage = (event) => {
  const message = event.data;
  if (!message || typeof message !== "object") return;
  if (message.type === "RESET_DECODER") {
    decoder.reset();
    self.postMessage({ type: "DECODER_RESET" });
    return;
  }
  if (message.type !== "DECODE_SEGMENT") return;
  const { segmentSeq, segmentDurationSec, capturedAtMs, buffer } = message;
  try {
    const result = decoder.decodeSegment(new Uint8Array(buffer), { segmentSeq, segmentDurationSec, capturedAtMs });
    self.postMessage({
      type: "CUES_DECODED",
      segmentSeq,
      capturedAtMs,
      cues: result.cues,
      decodeMs: Math.round(result.decodeMs * 100) / 100,
      droppedParityPairs: result.droppedParityPairs,
      nonSpeechCues: result.nonSpeechCues,
      ccBlocks: result.ccBlocks,
    });
  } catch (error) {
    self.postMessage({ type: "DECODE_ERROR", segmentSeq, message: String(error && error.message ? error.message : error) });
  }
};
