// TBN+ page, MAIN world (the page's own JavaScript context). Two jobs, both passive:
//   1. tell the extension's content script where the player is and what it is doing
//   2. report the live playlists of the player's own session when the service worker's webRequest
//      observer did not see them (contract §1, PLAYLIST_FALLBACK_URL). Three kinds exist:
//        mediatailor  .../[0-3].m3u8                 → CEA-608 (rewritten to /0.m3u8)
//        fast-jwp     .../manifest.m3u8 | .../sub_N.m3u8 → WebVTT subtitle media playlist
//        jwplive      .../live-video=<bw>.m3u8 | .../.m3u8 → CEA-608 / master
// It never touches the page's styling or blocks anything the player does.
(() => {
  if (window.__tbnSubSniffer) return; // injected twice into the same document
  window.__tbnSubSniffer = true;

  const SOURCE = "tbn-sub-main";
  const send = (type, payload) => window.postMessage({ source: SOURCE, type, payload }, "*");

  // ---- 1. passive playlist capture ----

  const MEDIATAILOR_VIDEO = /\/[0-3]\.m3u8(\?|$)/i;
  const FAST_SUB = /\/sub_\d+\.m3u8(\?|$)/i;
  const SUBTITLE_ANY = /\/(sub|subtitle|captions)[^/]*\.m3u8(\?|$)/i;
  const FAST_MASTER = /\/manifest\.m3u8(\?|$)/i;
  const JWLIVE_VIDEO = /live-video=\d+\.m3u8(\?|$)/i;

  /** Same rules as hls_poller.js classifyPlaylistUrl (this script cannot import modules). */
  const classifyUrl = (url) => {
    if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
    let host = "";
    try {
      host = new URL(url, location.href).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (host.includes("mediatailor.")) {
      if (MEDIATAILOR_VIDEO.test(url)) {
        const lowest = url.replace(/\/[0-3]\.m3u8/, "/0.m3u8");
        return { kind: "cea608", source: "mediatailor", playlistUrl: lowest, variantUrl: url, lowestUrl: lowest };
      }
      if (SUBTITLE_ANY.test(url)) return { kind: "webvtt", source: "mediatailor", playlistUrl: url, variantUrl: url, lowestUrl: url };
      return null; // MediaTailor master: never fetched (R2 same-session rule)
    }
    if (/(^|\.)fast\.jwp\.services$/i.test(host)) {
      if (FAST_SUB.test(url) || SUBTITLE_ANY.test(url)) {
        return { kind: "webvtt", source: "fast-jwp", playlistUrl: url, variantUrl: url, lowestUrl: url };
      }
      if (FAST_MASTER.test(url)) return { kind: "master", source: "fast-jwp", playlistUrl: url, variantUrl: url, lowestUrl: url };
      return null; // manifest/1.m3u8 and other video renditions are not caption playlists
    }
    if (/(^|\.)jwplive\.com$/i.test(host)) {
      if (SUBTITLE_ANY.test(url)) return { kind: "webvtt", source: "jwplive", playlistUrl: url, variantUrl: url, lowestUrl: url };
      if (JWLIVE_VIDEO.test(url)) return { kind: "cea608", source: "jwplive", playlistUrl: url, variantUrl: url, lowestUrl: url };
      if (/live-audio/i.test(url) || /keyframes\//i.test(url)) return null;
      if (/\.m3u8(\?|$)/i.test(url)) return { kind: "master", source: "jwplive", playlistUrl: url, variantUrl: url, lowestUrl: url };
      return null;
    }
    return null;
  };

  let lastKey = "";
  let lastPayload = null;

  const sourceForHost = (url) => {
    try {
      const host = new URL(url, location.href).hostname.toLowerCase();
      if (host.includes("mediatailor.")) return "mediatailor";
      if (/(^|\.)fast\.jwp\.services$/i.test(host)) return "fast-jwp";
      if (/(^|\.)jwplive\.com$/i.test(host)) return "jwplive";
    } catch { /* ignore */ }
    return "";
  };

  const emitPlaylist = (info) => {
    if (!info || !info.playlistUrl) return;
    // Never let a lower-priority video/master URL replace an already-captured WebVTT subtitle track.
    if (lastPayload && lastPayload.kind === "webvtt" && info.kind !== "webvtt") return;
    const key = `${info.kind}|${info.source}|${info.playlistUrl}`;
    if (key === lastKey) return;
    lastKey = key;
    lastPayload = { variantUrl: info.variantUrl || info.playlistUrl, lowestUrl: info.playlistUrl, kind: info.kind, source: info.source };
    send("PLAYLIST_FALLBACK_URL", lastPayload);
  };

  const noteUrl = (url) => {
    const info = classifyUrl(url);
    if (info) emitPlaylist(info);
  };

  /**
   * Passively inspect an already-fetched `.m3u8` response body (zero extra requests, same SSAI
   * session): catches MediaTailor-wrapped FAST WebVTT tracks (e.g. `5.m3u8`) declared via
   * `#EXT-X-MEDIA:...TYPE=SUBTITLES,URI="5.m3u8"` or media playlists listing `.vtt` segments.
   */
  const inspectM3u8Body = (responseUrl, text) => {
    if (typeof text !== "string" || !text.includes("#EXTM3U")) return;
    const source = sourceForHost(responseUrl);
    if (!source) return;
    if (text.includes("TYPE=SUBTITLES")) {
      const subs = [];
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line.startsWith("#EXT-X-MEDIA:") || !/TYPE=SUBTITLES/i.test(line)) continue;
        const uri = /URI="([^"]+)"/i.exec(line);
        if (!uri) continue;
        const lang = /LANGUAGE="([^"]*)"/i.exec(line);
        const name = /NAME="([^"]*)"/i.exec(line);
        subs.push({ uri: uri[1], lang: lang ? lang[1] : "", name: name ? name[1] : "" });
      }
      if (subs.length) {
        const chosen = subs.find((item) => /^en/i.test(item.lang) || /english/i.test(item.name)) || subs[0];
        try {
          const resolved = new URL(chosen.uri, responseUrl).href;
          emitPlaylist({ kind: "webvtt", source, playlistUrl: resolved, variantUrl: responseUrl });
          return;
        } catch { /* ignore bad URI */ }
      }
    }
    if (text.includes("#EXTINF:") && /^[^#\s].*\.vtt(\?|$)/im.test(text)) {
      emitPlaylist({ kind: "webvtt", source, playlistUrl: responseUrl, variantUrl: responseUrl });
    }
  };

  // Check any .m3u8 request (even pre-redirect cdn.jwplayer.com); inspectM3u8Body filters on finalUrl.
  const looksLikeM3u8 = (url) => typeof url === "string" && /\.m3u8(\?|$)/i.test(url);

  try {
    const originalFetch = window.fetch;
    if (typeof originalFetch === "function") {
      window.fetch = function (input) {
        const rawUrl = typeof input === "string" ? input : input && input.url;
        try {
          noteUrl(rawUrl);
        } catch { /* never break the page */ }
        const promise = originalFetch.apply(this, arguments);
        if (looksLikeM3u8(rawUrl) && promise && typeof promise.then === "function") {
          promise.then((response) => {
            if (!response || !response.ok || typeof response.clone !== "function") return;
            const finalUrl = response.url || rawUrl;
            response.clone().text().then((body) => inspectM3u8Body(finalUrl, body)).catch(() => {});
          }).catch(() => {});
        }
        return promise;
      };
    }
    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__tbnSubUrl = typeof url === "string" ? url : "";
        noteUrl(url);
      } catch { /* never break the page */ }
      return xhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        if (looksLikeM3u8(this.__tbnSubUrl) && !this.__tbnSubHooked) {
          this.__tbnSubHooked = true;
          this.addEventListener("load", () => {
            try {
              if (this.status >= 200 && this.status < 300 && typeof this.responseText === "string") {
                inspectM3u8Body(this.responseURL || this.__tbnSubUrl, this.responseText);
              }
            } catch { /* never break the page */ }
          });
        }
      } catch { /* never break the page */ }
      return xhrSend.apply(this, arguments);
    };
  } catch { /* the page froze these: the service worker's observer still works */ }

  // ---- 2. player state ----

  const CHANNEL_PATH = /^\/m\/[A-Za-z0-9]+\/([a-z0-9-]+)/i;

  const readState = () => {
    const hit = location.pathname.match(CHANNEL_PATH);
    const host = document.querySelector(".jwplayer");
    let playerId = "";
    let state = "";
    let hasCaptionTrack = false;
    let captionsActive = false;
    if (host && typeof window.jwplayer === "function") {
      playerId = host.id || "";
      try {
        const player = window.jwplayer(playerId);
        state = String(player.getState() || "");
        hasCaptionTrack = player.getCaptionsList().length > 1;
        captionsActive = hasCaptionTrack && player.getCurrentCaptions() > 0;
      } catch { /* player not ready yet */ }
    }
    return {
      onLivePage: Boolean(hit) && Boolean(host),
      channelSlug: hit ? hit[1].toLowerCase() : "",
      playerId,
      state,
      hasCaptionTrack,
      captionsActive,
      fullscreen: Boolean(document.fullscreenElement),
    };
  };

  let lastState = "";
  let lastPath = location.pathname;
  let lastChannelSlug = "";
  const announce = () => {
    const payload = readState();
    // SPA channel switch (or any path change): the playlist of the previous channel is not this one's.
    if (location.pathname !== lastPath || payload.channelSlug !== lastChannelSlug) {
      lastPath = location.pathname;
      if (payload.channelSlug !== lastChannelSlug) lastChannelSlug = payload.channelSlug;
      lastKey = "";
      lastPayload = null;
    }
    const key = JSON.stringify(payload);
    if (key === lastState) return;
    lastState = key;
    send("PLAYER_STATE", payload);
  };
  setInterval(announce, 400);
  announce();
  document.addEventListener("fullscreenchange", announce, true);

  // ---- 3. what the content script may ask for ----

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.source !== "tbn-sub-content") return;
    if (message.type === "REQUEST_PLAYER_STATE") {
      send("PLAYER_STATE", readState());
      return;
    }
    if (message.type === "REQUEST_PLAYLIST_URL") {
      // The content script (re)attached and cannot find the playlist: answer with the last one seen,
      // even when the page's own fetch already happened before this listener existed.
      if (lastPayload) send("PLAYLIST_FALLBACK_URL", lastPayload);
      return;
    }
    if (message.type !== "ENSURE_CAPTIONS_ON") return;
    try {
      const host = document.querySelector(".jwplayer");
      const player = window.jwplayer(host.id);
      // The caption track must stay selected: its text in .jw-captions is the playback anchor.
      if (player.getCaptionsList().length > 1 && player.getCurrentCaptions() === 0) player.setCurrentCaptions(1);
    } catch { /* player not ready */ }
  });
})();
