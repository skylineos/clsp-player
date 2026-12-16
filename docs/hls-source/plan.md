> **Original plan, as approved.** Several details changed during implementation (start segment count, drift handling, failure pacing, no in-place session renewal). See [results.md](results.md) for what was actually built.

# Plan: HLS (fMP4) ingest source for CLSP Player

## Context
CLSP Player currently ingests only from a CLSP/MQTT server (Paho in a hidden iframe → `Conduit` → `IovPlayer` → MSE). The goal is to also play a standard HLS-over-fMP4 stream, e.g. mediamtx at `http://<host>:8888/frontyard/`, selected simply by passing an `http(s)://` URL where a `clsp(s)://` URL goes today. Latency target is "live-edge, simple" (no LL-HLS).

What was confirmed against the sample mediamtx stream (`localhost:8888/frontyard`):
- `index.m3u8` is a master playlist (`CODECS="avc1.4d0029"`, 1280x960, H.264 only, no audio) pointing to `video1_stream.m3u8`.
- The media playlist is HLS v10 with `#EXT-X-MAP` (init segment = `ftyp+moov`), ~3.77 s segments, no `EXT-X-PART`, 7-segment window, `EXT-X-INDEPENDENT-SEGMENTS`.
- Each segment is one `moof+mdat` (~2 MB, one GOP, no `styp`). `mfhd` sequence number sits at bytes 20-23, which is what `MSEWrapper.#formatMoof` already patches.
- Session handling (re-probed after the server restart, both `localhost:8888` and `10.43.212.130:8888`): the entry URL 302s to `?cookieCheck=1`, then serves the master playlist. A cookie-less request straight to the media playlist, init, or a segment returns `401 {"error":"session not found"}`. When the client does not carry the `hlsSession` cookie (Secure cookies are not stored over plain http to a non-localhost IP), mediamtx puts `?session=<uuid>` in every URI it hands out: the variant URI, `EXT-X-MAP`, and each segment. So no cookies are needed as long as the player starts at the entry URL and keeps each URI's query string. mediamtx also echoes `Access-Control-Allow-Origin` for the page origin, so cross-origin `fetch` works. (No `Access-Control-Allow-Credentials` is sent, so `credentials:'include'` would not.)

## Design
The seam is `IovPlayer`, which talks to `this.clspClient.conduit` through a small duck-typed contract: `initialize()`, `play() → {mimeCodec, moov}`, a `VIDEO_SEGMENT_RECEIVED` event, `stop()`, `segmentUsed(bytes)`, `destroy()`, plus the reconnect/error events. Implement the same contract for HLS and dispatch on the stream configuration. MSE code is reused unchanged apart from the guards below.

### 1. `StreamConfiguration` — recognize http(s)  (`src/js/iov/StreamConfiguration.js`)
- `generateConfigFromUrl`: accept `http:`/`https:` in addition to `clsp(s):`. Set `sourceType: 'hls'`, `useSSL`, default ports 80/443, keep host/port. Do not use "last path segment" as the stream name for HLS: derive `playlistUrl` (if the path ends in `/` or has no `.m3u8`, append `index.m3u8`, the mediamtx convention) and use the path as `streamName`.
- Add a `sourceType` field (default `'clsp'`) through the constructor, `factory`, `fromObject`, `toObject`; make the `protocol`/`url` getters return the http(s) `playlistUrl` for HLS.
- Existing `clsp(s)` parsing and JWT handling stay untouched. (Pre-existing bugs, out of scope: `destroy()` uses a nonexistent `this.logger`; `clone()` spreads an object.)

### 2. New `HlsClient`  (`src/js/iov/Source/HlsClient.js`, plus `hlsPlaylist.js` for pure parsing)
Implements the contract above using `fetch`; extends the repo's `EventEmitter`/`Destroyable` and reuses `Conduit.events` string constants so `IovPlayer`'s event wiring stays the same.
- `initialize()`: fetch `playlistUrl`; if it is a master playlist, choose the highest-`BANDWIDTH` variant and read its `CODECS`; resolve relative URIs with `new URL(rel, base)`, which keeps the `?session=` query. Always re-enter at the entry URL on (re)start, since that is where the session is minted; never rewrite or strip query strings. `fetch` follows the `cookieCheck` 302 automatically.
- `play()`: fetch the media playlist, fetch the `EXT-X-MAP` init segment (→ `moov`, appended as-is by the existing `appendMoov`), build `mimeCodec` as `video/mp4; codecs="<CODECS>"` (fallback: derive `avc1.PPCCLL` from the `avcC` box in the init segment). Start from the **newest** segment, then resolve `{mimeCodec, moov}`.
- Poll loop: re-fetch the media playlist about every `TARGETDURATION/2`; track the last appended `MEDIA-SEQUENCE`; fetch new segments in order and emit them as `VIDEO_SEGMENT_RECEIVED`. If the player has fallen behind the window (gap in sequence), skip to the newest segment. Pause polling in `stop()`; resume on the next `play()`.
- Hold fetched segments until `IovPlayer` signals the SourceBuffer has the init segment (new optional hook `transport.onReadyForSegments?.()`, called after `appendMoov` in the `sourceopen` handler). Otherwise the first, expensive 3.8 s segment would be dropped by `#showVideoSegment`/`MSEWrapper` before MSE is open.
- Errors: N consecutive fetch failures (or a playlist that stops advancing for several target durations) → emit `RECONNECT_FAILURE` so `Iov`/`IovPlayerCollection` restart it. Use `AbortController` for in-flight fetches on stop/destroy.
- `fetch` uses the default credentials mode (no cookies). A 401 mid-stream (`session not found`, e.g. the session expired) is handled like any failure: re-enter at the entry URL to get a new session, and only after repeated failures emit `RECONNECT_FAILURE`.
- `segmentUsed()` is a no-op (or byte counter); it exists only to satisfy the contract.

### 3. `IovPlayer` dispatch  (`src/js/iov/Player/IovPlayer.js`)
- In `initialize()` (line ~205): create `ClspClient` for `sourceType === 'clsp'`, `HlsClient` for `'hls'`; keep the existing handlers. Keep the client for lifecycle (`initialize`/`destroy`) and introduce `this.transport` (`clspClient.conduit` or the `HlsClient`) for `play/stop/segmentUsed/on`, replacing the 5-6 direct `this.clspClient.conduit` uses.
- Segment handler (line ~253): read `data.clspMessage.payloadBytes`, falling back to `data.payloadBytes` so HLS can emit a flat payload.
- Drift correction (lines ~552-561): the current rule (`drift > avgInterval + 2s`) assumes ~33 ms fragments; with 3.8 s segments it would repeatedly seek. Let the transport supply a threshold (`transport.driftThresholdSeconds ?? existing formula`); for HLS use roughly 2 × target duration, tuned during manual testing.
- Call `this.transport.onReadyForSegments?.()` after a successful `appendMoov`.

### 4. MSE adjustments  (`src/js/iov/Player/MSE/`)
- `MSEWrapper.#formatMoof`: guard instead of blindly writing bytes 20-23. Walk the top-level boxes to find `moof`, then its `mfhd`, and patch there (no-op if not found). Handles `styp`-prefixed CMAF segments from other servers; behaves identically for current CLSP data.
- `SourceBuffer` queue-age drop (`DRIFT_THRESHOLD = 2` s, `SourceBuffer.js:24`): allow it to be raised per source (e.g. `2 × target duration`) so bursts of whole segments aren't discarded. Pass it via `initializeSourceBuffer` options or a setter used by `IovPlayer`.
- `SourceBuffer` keeps `mode = 'sequence'`, so the segments' absolute `tfdt` values need no handling.

### 5. Public surface & docs
- `index.d.ts`: add `sourceType` (and the existing-but-undeclared fields) to `StreamConfiguration`; note http(s) URLs in the `changeSrc` docs.
- `README.md`: new "HLS (fMP4) sources" section: URL form, requirements (fMP4/CMAF segments, H.264/AVC, single muxed rendition, `EXT-X-MAP` init), CORS/cookie requirements, expected latency (~1 segment + poll interval, ≥ 4-8 s, not LL-HLS).
- Demo: allow an `http(s)` URL in the existing single-player input (`demos/single-player/`); no new webpack entry.
- `CHANGELOG.md` entry; no version bump (release flow is `scripts/version.sh`).

### Out of scope (explicit)
LL-HLS parts / blocking reload, audio or separate audio renditions, ABR switching, DRM, MPEG-TS HLS, seeking/DVR.

## Tests (Jest, follow existing `__tests__`/`__mocks__` layout)
- `src/js/iov/__tests__/StreamConfiguration.test.js` (none exists today): clsp/clsps unchanged; `http://host:8888/frontyard/` → `sourceType 'hls'`, `playlistUrl .../index.m3u8`, default ports; `.m3u8` URL passed through.
- `src/js/iov/Source/__tests__/hlsPlaylist.test.js`: master and media playlist parsing (use the sample playlists above as fixtures), relative URL resolution, avcC → codec-string derivation from a small init-segment fixture.
- `src/js/iov/Source/__tests__/HlsClient.test.js` with a mocked global `fetch`: starts at newest segment, appends only new sequence numbers, skips ahead on gap, holds segments until ready hook, emits `RECONNECT_FAILURE` after repeated failures, stops polling on `stop()`/`destroy()`.
- `MSEWrapper.test.js`: `#formatMoof` patches `mfhd` for plain `moof` and `styp`-prefixed buffers, leaves other buffers untouched.

## Verification
1. `yarn test:dev`, `yarn lint`, `yarn validate:ts` all pass.
2. `yarn run serve`, open `http://localhost:8080`, enter `http://<mediamtx-host>:8888/frontyard/` in the single-player demo (try `localhost:8888` and `10.43.212.130:8888`; `localStorage.setItem('skylineos.clsp-player.logLevel', 5)` for logs). Expect: playlist/init/segment requests in the Network tab, video starts within ~1 segment, then plays continuously with no repeating `currentTime` jumps, no queue flush/"Stream frozen" log lines, and a stable buffer length.
3. Session check: confirm in the Network tab that the media playlist, init and segment requests all carry `?session=` and return 200 cross-origin from `localhost:8080`; also confirm recovery after the session expires (restart mediamtx mid-play).
4. Resilience: stop the mediamtx source mid-play, then restore it; confirm `RECONNECT_FAILURE` → automatic restart and recovery. Switch tabs away and back (hidden-tab path). Confirm an existing `clsp://` stream still plays (regression).
5. Note: automated wdio tests are not extended in this change; they run against a live CLSP server.
