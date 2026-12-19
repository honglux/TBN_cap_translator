// TBN+ page, MAIN world (the page's own JavaScript context). Two jobs, both passive:
//   1. tell the extension's content script where the player is and what it is doing — including,
//      every 250 ms, where an on-demand (VOD) episode currently is (contract §1, PLAYER_TIME)
//   2. report the playlists / caption tracks of the player's own session when the service worker's
//      webRequest observer did not see them (contract §1, PLAYLIST_FALLBACK_URL). Five kinds exist:
//        mediatailor  .../[0-3].m3u8                 → CEA-608 (rewritten to /0.m3u8)
//        fast-jwp     .../manifest.m3u8 | .../sub_N.m3u8 → WebVTT subtitle media playlist
//        jwplive      .../live-video=<bw>.m3u8 | .../.m3u8 → CEA-608 / master
//        jwp-vod      cdn.jwplayer.com/tracks/<id>.vtt → a whole episode's WebVTT captions (VOD)
//        jwp-vod      *.jwpsrv.com/…/<name>.webvtt.m3u8 → the same as an HLS playlist (VOD)
// It never touches the page's styling or blocks anything the player does. It is a plain script,
// not a module (Chrome injects it with world: "MAIN"): nothing may be imported here.
(() => {
  if (window.__tbnSubSniffer) return; // injected twice into the same document
  window.__tbnSubSniffer = true;

  const SOURCE = "tbn-sub-main";
  const send = (type, payload) => window.postMessage({ source: SOURCE, type, payload }, "*");

  // ---- 1. passive playlist and caption-track capture ----

  const MEDIATAILOR_VIDEO = /\/[0-3]\.m3u8(\?|$)/i;
  const FAST_SUB = /\/sub_\d+\.m3u8(\?|$)/i;
  const SUBTITLE_ANY = /\/(sub|subtitle|captions)[^/]*\.m3u8(\?|$)/i;
  const FAST_MASTER = /\/manifest\.m3u8(\?|$)/i;
  const JWLIVE_VIDEO = /live-video=\d+\.m3u8(\?|$)/i;
  const JWP_TRACK = /\/tracks\/[^/]+\.vtt(\?|$)/i;
  const JWP_THUMBNAILS = /\/strips\//i;
  const JWP_VOD_HLS = /\/[^/]*\.webvtt\.m3u8(\?|$)/i;
  const JWP_MANIFEST = /\/manifests\/[^/]+\.m3u8(\?|$)/i;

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
    // Captions of an on-demand JW Platform item. The thumbnail scrubbing strips end in .vtt as well
    // (cdn.jwplayer.com/strips/<mediaId>-120.vtt): sprite sheets, never a word of caption.
    if (host === "cdn.jwplayer.com") {
      if (JWP_THUMBNAILS.test(url)) return null;
      if (JWP_TRACK.test(url)) return { kind: "vod-vtt", source: "jwp-vod", playlistUrl: url, variantUrl: url, lowestUrl: url };
      return null;
    }
    if (/(^|\.)jwpsrv\.com$/i.test(host)) {
      if (JWP_VOD_HLS.test(url)) return { kind: "vod-vtt-hls", source: "jwp-vod", playlistUrl: url, variantUrl: url, lowestUrl: url };
      return null;
    }
    return null;
  };

  const isVodInfo = (info) => Boolean(info) && info.source === "jwp-vod";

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

  /** True for the master playlist of an on-demand item: its TYPE=SUBTITLES lines name the track. */
  const isVodManifest = (url) => {
    try {
      return new URL(url, location.href).hostname.toLowerCase() === "cdn.jwplayer.com" && JWP_MANIFEST.test(url);
    } catch {
      return false;
    }
  };

  const emitPlaylist = (info) => {
    if (!info || !info.playlistUrl) return;
    // Never let a lower-priority video/master URL replace an already-captured WebVTT subtitle track.
    if (lastPayload && lastPayload.kind === "webvtt" && info.kind !== "webvtt") return;
    // Live and on-demand stay apart, as in hls_poller.js shouldAdoptPlaylist: the captions of an
    // on-demand item (an ad's, or a VOD page's) never replace a live channel's stream, while a live
    // stream always takes the page back; among on-demand tracks the single file is preferred.
    if (lastPayload && !isVodInfo(lastPayload) && isVodInfo(info)) return;
    if (lastPayload && isVodInfo(lastPayload) && lastPayload.kind === "vod-vtt" && isVodInfo(info) && info.kind !== "vod-vtt") return;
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
   * `#EXT-X-MEDIA:...TYPE=SUBTITLES,URI="5.m3u8"` or media playlists listing `.vtt` segments, and the
   * WebVTT playlist an on-demand item's manifest declares the same way.
   */
  const inspectM3u8Body = (responseUrl, text) => {
    if (typeof text !== "string" || !text.includes("#EXTM3U")) return;
    const source = sourceForHost(responseUrl);
    const vodManifest = !source && isVodManifest(responseUrl);
    if (!source && !vodManifest) return;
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
          if (source) {
            emitPlaylist({ kind: "webvtt", source, playlistUrl: resolved, variantUrl: responseUrl });
          } else {
            // Only a real *.jwpsrv.com WebVTT playlist is the episode's captions; nothing else is guessed.
            const info = classifyUrl(resolved);
            if (info && info.kind === "vod-vtt-hls") {
              emitPlaylist({ kind: info.kind, source: info.source, playlistUrl: info.playlistUrl, variantUrl: responseUrl });
            }
          }
          return;
        } catch { /* ignore bad URI */ }
      }
    }
    if (source && text.includes("#EXTINF:") && /^[^#\s].*\.vtt(\?|$)/im.test(text)) {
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

  // Every route TBN+ mounts a `.jwplayer` on (research R20). Browse pages ("/", "/p/…") never match.
  const MEDIA_PAGE = /^\/m\/([A-Za-z0-9]+)\/([a-z0-9-]+)/i; // a live channel or an on-demand item
  const CATEGORY_MEDIA_PAGE = /^\/c\/m\/([A-Za-z0-9]+)/i;
  const SERIES_PAGE = /^\/(?:c\/s|c\/sy|s)\/([A-Za-z0-9]+)/i; // /s/<id>, /c/s/<id>, /c/sy/<id>

  const readRoute = () => {
    const path = location.pathname;
    const media = path.match(MEDIA_PAGE);
    if (media) return { media: true, id: media[1], slug: media[2].toLowerCase() };
    const categoryMedia = path.match(CATEGORY_MEDIA_PAGE);
    if (categoryMedia) return { media: true, id: categoryMedia[1], slug: "" };
    const series = path.match(SERIES_PAGE);
    if (series) return { media: true, id: series[1], slug: "" };
    return null;
  };

  const episodeParam = () => {
    try {
      const params = new URLSearchParams(location.search);
      return params.get("e") || params.get("episodeId") || "";
    } catch {
      return "";
    }
  };

  /** A captions or subtitles track of a playlist item — never a thumbnail strip, whatever its kind says. */
  const isCaptionTrack = (track) => {
    if (!track || typeof track !== "object") return false;
    const kind = String(track.kind || "").toLowerCase();
    if (kind !== "captions" && kind !== "subtitles") return false;
    const file = String(track.file || track.url || "");
    return /^https:\/\//i.test(file) && !JWP_THUMBNAILS.test(file);
  };

  const trackLanguage = (track) => String((track && (track.language || track.srclang || track.label || track.name)) || "");

  const LIVE_SOURCE = /mediatailor\.|jwplive\.com|fast\.jwp\.services|\/ssai\.m3u8(\?|$)/i;

  const positionOf = (player) => {
    try {
      const position = Number(player.getPosition());
      return Number.isFinite(position) && position > 0 ? position : 0;
    } catch {
      return 0;
    }
  };

  /**
   * What the player is playing. `mediaMode` is what keeps live and on-demand apart (contract §1):
   * a live source host is live whatever its duration says (a DVR window is finite too); otherwise a
   * finite duration or a JW Platform caption track means on-demand; a stream with no end is live;
   * until the player has an item it is unknown.
   */
  const readPlayer = (host) => {
    const info = {
      playerId: "", state: "", hasCaptionTrack: false, captionsActive: false,
      mediaMode: "unknown", mediaId: "", mediaTitle: "", durationSec: 0, vodCaptionUrl: "", vodTracksReady: false,
    };
    if (!host || typeof window.jwplayer !== "function") return info;
    info.playerId = host.id || "";
    const safe = (read, fallback) => {
      try {
        return read();
      } catch {
        return fallback; // the player is not that far along yet
      }
    };
    const player = safe(() => window.jwplayer(info.playerId), null);
    if (!player || typeof player.getPlaylistItem !== "function") return info;
    info.state = String(safe(() => player.getState(), "") || "");
    const inAd = adPlaying(host);
    // During an ad break player.getDuration() reports the ad's own length (e.g. 15–30 s), never the
    // main stream's; prefer playlistItem.duration when available so buffering VOD stays VOD and live
    // pre-rolls are never misclassified as on-demand episodes.
    const rawDuration = inAd ? 0 : Number(safe(() => player.getDuration(), 0));
    const item = safe(() => player.getPlaylistItem(), null);
    const rawItemDuration = item ? Number(item.duration) : 0;
    const itemDurationSec = Number.isFinite(rawItemDuration) && rawItemDuration > 0
      ? Math.round(rawItemDuration * 1000) / 1000 : 0;
    info.durationSec = Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.round(rawDuration * 1000) / 1000 : itemDurationSec;
    const captionsList = safe(() => player.getCaptionsList(), []);
    const currentCaptions = Number(safe(() => player.getCurrentCaptions(), 0));
    const tracks = item && Array.isArray(item.tracks) ? item.tracks.filter(isCaptionTrack) : [];
    info.hasCaptionTrack = tracks.length > 0 || (Array.isArray(captionsList) && captionsList.length > 1);
    info.captionsActive = info.hasCaptionTrack && currentCaptions > 0;
    if (item) {
      info.mediaId = String(item.mediaid || item.mediaId || "");
      info.mediaTitle = String(item.title || item.name || "").slice(0, 120);
      const english = tracks.find((track) => /^en/i.test(trackLanguage(track)) || /english/i.test(trackLanguage(track)));
      const chosen = english || tracks[0];
      if (chosen) info.vodCaptionUrl = String(chosen.file || chosen.url || "");
    }
    // Once the item is under way, its tracks are what they are; a file that lists none has none.
    info.vodTracksReady = Boolean(item) && (Array.isArray(item.tracks) || ["", "idle", "loading"].indexOf(info.state) < 0);
    const files = []
      .concat(item && Array.isArray(item.sources) ? item.sources : [], item && Array.isArray(item.allSources) ? item.allSources : [])
      .map((source) => String((source && (source.file || source.url)) || ""));
    const liveHost = files.some((file) => LIVE_SOURCE.test(file));
    const liveMeta = Boolean(item && (item.live === true || item.isLive === true
      || /^live(?:\s|$|-)/i.test(String(item.contentType || ""))));
    if (liveHost || liveMeta) info.mediaMode = "live";
    else if (info.durationSec > 0 || info.vodCaptionUrl) info.mediaMode = "vod";
    else if (!inAd && ["", "idle", "loading"].indexOf(info.state) < 0) info.mediaMode = "live"; // no end in sight
    return info;
  };
  const slugify = (text) => String(text || "")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  /**
   * The slug an on-demand episode is known by to the translation session: "vod-" plus the URL's slug
   * where there is one, else one made from the title, else the item's media id. Lower-case letters,
   * digits and dashes only, 80 characters at most (the same alphabet as a live channel's slug).
   */
  const vodSlug = (route, info) => {
    let slug = route && route.slug ? route.slug : slugify(info.mediaTitle);
    if (!slug) slug = slugify(info.mediaId) || String((route && route.id) || "").toLowerCase();
    slug = slug.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 76);
    return "vod-" + slug;
  };

  let adFlag = false; // an ad started and has not ended (the player's own word)
  const adPlaying = (host) => adFlag || Boolean(host && host.classList && host.classList.contains("jw-flag-ads"));

  const readState = () => {
    const route = readRoute();
    const host = document.querySelector(".jwplayer");
    const info = readPlayer(host);
    const onPage = Boolean(route) && Boolean(host);
    const vod = onPage && info.mediaMode === "vod";
    return {
      onLivePage: onPage,
      mediaMode: onPage ? info.mediaMode : "unknown",
      mediaId: info.mediaId,
      // A live channel keeps the slug of its URL, exactly as before; an episode gets "vod-<slug>".
      channelSlug: !onPage ? "" : vod ? vodSlug(route, info) : route.slug,
      mediaTitle: vod ? info.mediaTitle : "",
      durationSec: info.durationSec,
      playerId: info.playerId,
      state: info.state,
      adPlaying: adPlaying(host),
      hasCaptionTrack: info.hasCaptionTrack,
      captionsActive: info.captionsActive,
      vodCaptionUrl: vod ? info.vodCaptionUrl : "",
      vodTracksReady: vod ? info.vodTracksReady : false,
      fullscreen: Boolean(document.fullscreenElement),
    };
  };

  // ---- 3. the player's own events ----

  let boundPlayer = null;

  const playerTime = (player, info, seeked) => {
    send("PLAYER_TIME", {
      mediaId: info.mediaId,
      positionSec: positionOf(player),
      durationSec: info.durationSec,
      adPlaying: adPlaying(document.querySelector(".jwplayer")),
      seeked: Boolean(seeked),
    });
  };

  /**
   * Listen to the player's ads and seeks. A route change or a new episode can hand the page a new
   * player object under the same id, so this is re-checked on every state announcement.
   */
  const bindPlayer = (host) => {
    if (!host || !host.id || typeof window.jwplayer !== "function") return;
    let player = null;
    try {
      player = window.jwplayer(host.id);
    } catch {
      return;
    }
    if (!player || player === boundPlayer || typeof player.on !== "function") return;
    boundPlayer = player;
    const on = (name, handler) => {
      try {
        player.on(name, handler);
      } catch { /* an older player without this event */ }
    };
    on("adPlay", () => {
      adFlag = true;
      announce();
    });
    for (const name of ["adComplete", "adSkipped", "adError"]) {
      on(name, () => {
        adFlag = false;
        announce();
      });
    }
    // The player reports a seek twice: when it starts (with the target) and when it lands. Both
    // reach the content script at once, so the episode's window moves before the picture does.
    const onSeek = (event) => {
      const info = readPlayer(document.querySelector(".jwplayer"));
      if (info.mediaMode !== "vod") return;
      const offset = Number(event && event.offset);
      if (Number.isFinite(offset) && offset >= 0) {
        send("PLAYER_TIME", {
          mediaId: info.mediaId, positionSec: offset, durationSec: info.durationSec,
          adPlaying: adPlaying(document.querySelector(".jwplayer")), seeked: true,
        });
        return;
      }
      playerTime(player, info, true);
    };
    on("seek", onSeek);
    on("seeked", onSeek);
  };

  const baseSlug = (slug) => String(slug || "").replace(/^vod-/, "");

  let lastState = "";
  let lastPath = location.pathname;
  let lastChannelSlug = "";
  let lastMediaId = "";
  let lastEpisode = episodeParam();
  const announce = () => {
    const host = document.querySelector(".jwplayer");
    if (location.pathname !== lastPath) boundPlayer = null; // the new page may have a new player
    bindPlayer(host);
    let payload = readState();
    const episode = episodeParam();
    // Reset only on a genuine route, episode, media item or channel switch — never during the
    // initial "" -> id or <slug> -> vod-<slug> resolution on the same page.
    const pathChanged = location.pathname !== lastPath;
    const episodeChanged = Boolean(lastEpisode) && episode !== lastEpisode;
    const mediaChanged = Boolean(lastMediaId) && Boolean(payload.mediaId) && payload.mediaId !== lastMediaId;
    const slugChanged = Boolean(lastChannelSlug) && Boolean(payload.channelSlug)
      && baseSlug(payload.channelSlug) !== baseSlug(lastChannelSlug);
    if (pathChanged || episodeChanged || mediaChanged || slugChanged) {
      const hadAdFlag = adFlag;
      lastPath = location.pathname;
      lastEpisode = episode;
      lastKey = "";
      lastPayload = null;
      adFlag = false;
      if (hadAdFlag) payload = readState();
      lastChannelSlug = payload.channelSlug;
      lastMediaId = payload.mediaId;
    } else {
      if (payload.channelSlug) lastChannelSlug = payload.channelSlug;
      if (payload.mediaId) lastMediaId = payload.mediaId;
      if (episode) lastEpisode = episode;
    }
    const key = JSON.stringify(payload);
    if (key === lastState) return;
    lastState = key;
    send("PLAYER_STATE", payload);
  };
  setInterval(announce, 400);
  announce();
  document.addEventListener("fullscreenchange", announce, true);

  // Where an on-demand episode is, four times a second while it plays (contract §1, PLAYER_TIME).
  setInterval(() => {
    const host = document.querySelector(".jwplayer");
    if (!host || !host.id || typeof window.jwplayer !== "function") return;
    let player = null;
    try {
      player = window.jwplayer(host.id);
    } catch {
      return;
    }
    if (!player || typeof player.getState !== "function") return;
    const info = readPlayer(host);
    if (info.state !== "playing" || info.mediaMode !== "vod") return;
    playerTime(player, info, false);
  }, 250);

  // ---- 4. what the content script may ask for ----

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
