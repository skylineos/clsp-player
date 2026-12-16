# HLS (fMP4) source: implementation results

Status: implemented and tested locally on 2026-12-15; not committed.
The approved plan is in [plan.md](plan.md).

## What was built

Pass an `http://` or `https://` URL where a `clsp://` URL goes today and the player plays it as a live HLS stream made of fMP4 segments (tested with mediamtx).

| Area | File | Change |
|---|---|---|
| URL parsing | `src/js/iov/StreamConfiguration.js` | Accepts `http(s):`. New fields `sourceType` (`clsp` or `hls`) and `playlistUrl`, getter `isHls`. A base path gets `index.m3u8` appended; the query string is kept. |
| Playlist parsing | `src/js/iov/Source/hlsPlaylist.js` (new) | Pure functions: master and media playlist parsing, URI resolution, variant selection, codec string from `CODECS` or the init segment's `avcC` box. |
| HLS source | `src/js/iov/Source/HlsClient.js` (new) | Same contract as the Conduit (`initialize`, `play`, `stop`, `segmentUsed`, events), implemented with `fetch`. Polls the playlist and emits new segments. |
| Wiring | `src/js/iov/Player/IovPlayer.js` | Creates `HlsClient` for HLS configurations, otherwise `ClspClient`. New `this.transport` (the Conduit or the `HlsClient`). Transport-specific drift threshold, seek target and ready hook. |
| MSE | `src/js/iov/Player/MSE/MSEWrapper.js` | `findMfhdSequenceNumberOffset` replaces the hardcoded byte 20; `queueAgeLimitSeconds` is applied to the SourceBuffer. |
| Docs | `README.md`, `index.d.ts`, `CHANGELOG.md` | HLS section, typings, "Unreleased" entry. |

## Behavior

- **Session handling.** mediamtx answers 401 ("session not found") for the media playlist, init and segments unless the `hlsSession` cookie is sent. Secure cookies are not stored over plain http to a non-localhost IP, and the page is on another origin, so cookies are not used. In that case mediamtx puts `?session=<uuid>` in every URI it hands out (variant, `EXT-X-MAP`, segments). The player always starts at the entry URL, follows its `cookieCheck` redirect, and preserves every query string. No custom request headers or `cache` option are used, because they would force a CORS preflight that mediamtx only partly allows (`Authorization, Range`).
- **Live edge.** Starts with the two newest segments (`START_SEGMENT_COUNT`, default 2), then polls about every half target duration (2 s for 4 s segments) and emits each new segment in order. If the player falls out of the playlist window, it jumps to the newest segment. Segments fetched before the SourceBuffer has the init segment are held, not dropped (`onReadyForSegments`).
- **Delay behind live.** Roughly 8-12 s with this stream (3.7 s segments, no LL-HLS).
- **Drift.** The CLSP rule (`drift > average interval + 2 s`) assumes ~33 ms fragments. For HLS the transport supplies the threshold: `targetDuration * (START_SEGMENT_COUNT + 2)` (about 15 s). A correction seeks to `bufferEnd - targetDuration * START_SEGMENT_COUNT`, keeping the cushion. The SourceBuffer queue-age limit is raised to `max(2, 2 * targetDuration)` seconds.
- **Failure handling.**
  - Transient fetch errors are retried (1 s apart, 3 consecutive failures).
  - A 401, 403 or 404, three consecutive failures, or a playlist that stops advancing for 5 target durations emits `RECONNECT_FAILURE`. `IovPlayerCollection` then recreates the player, which re-enters at the entry URL and gets a new session.
  - A failed `initialize` or `play` takes `FAILURE_DELAY` (1 s) to report the failure. `IovPlayerCollection` retries these up to 100 times with no delay. A CLSP connect timeout is naturally slow, but an HTTP error is instant, so without this all 100 retries were used within about 100 ms.

## Differences from the plan

1. **Start at two segments, not the newest.** Starting at only the newest segment left no cushion and playback stalled whenever a segment arrived late (readyState dropped to 2). Pending segments are therefore a queue, not a single slot.
2. **Drift threshold and seek target.** The first threshold (2x target duration) was crossed by the normal cushion (7.4-8.7 s) and caused one seek plus a stall. Both threshold and seek target now account for `START_SEGMENT_COUNT`.
3. **No in-place session renewal.** The plan had the client re-enter at the entry URL itself after a 401. It now emits `RECONNECT_FAILURE` and lets the existing player recreation do that.
4. **Failure pacing.** `FAILURE_DELAY` is new (see above).
5. **Timings are overridable** (`POLL_INTERVAL`, `STALL_TIMEOUT`, `RETRY_DELAY`, `FAILURE_DELAY`, `START_SEGMENT_COUNT`) so tests don't wait for seconds. Jest's fake timers do not work in this repo: the Babel `corejs3` transform replaces `setTimeout` and `Date.now` with copies captured at import. The HlsClient tests use short real timers.

## Verification

Automated:

- `npx jest --coverage=false`: 8 suites, 103 passed, 6 todo (pre-existing).
- `npx eslint .`: 0 errors, 3 pre-existing warnings.
- `yarn validate:ts` passes.
- New tests: `StreamConfiguration.test.js`, `hlsPlaylist.test.js`, `HlsClient.test.js`, and additions to `MSEWrapper.test.js` (moof offset, queue age limit).

Manual, headless Google Chrome 159 against the demo (dist build served by `yarn serve`), driven over the DevTools protocol:

| Scenario | Result |
|---|---|
| `http://10.43.212.130:8888/frontyard/`, two 60 s runs | First frame in under 1 s, 0 stalls, 0 seeks, steady 6.4 s buffer ahead, all requests 200 with `?session=`, no errors |
| `http://localhost:8888/frontyard/`, 25 s | First frame in about 1 s, 0 stalls, 0 seeks, all 200 |
| Before the drift fix (same stream) | One seek (6.09 to 14.76) and one stall, which led to the change above |
| Before the failure-pacing fix, source down for 8 s (throwaway local proxy returning 401, then 503) | Player recreated itself, burned 100 retries in about 100 ms, gave up, video `src` left empty |
| Same outage after the fix | About 7 paced retries, recreated, playback resumed on a fresh session, no further stalls |

## Not verified

- A CLSP (MQTT) stream in a browser. No CLSP server was available. The CLSP path changed only from `clspClient.conduit` to `this.transport` (the same object), and the CLSP `StreamConfiguration` tests pass.
- Switching browser tabs away and back (hidden-tab path).
- Other HLS servers, and streams with several variants. Not supported: LL-HLS parts, adaptive bitrate, MPEG-TS, DVR/seek.
- The existing wdio end-to-end tests were not run or extended.

## Audio (added afterwards)

mediamtx publishes audio as a separate rendition (`#EXT-X-MEDIA:TYPE=AUDIO` with its own playlist, init segment and segments), with the same media sequence numbers and durations as the video.  The player has one SourceBuffer, so rather than add a second one, the two streams are combined in the browser:

- `src/js/iov/Source/mp4Merge.js` (new): merges the video and audio init segments into one `moov` with two tracks.  Both source tracks are numbered 1, so the audio track is renumbered (`tkhd`, `trex`, `mvhd` next track id) and so is every audio segment (`tfhd`).  Timestamps are not changed.
- `hlsPlaylist.js`: parses `EXT-X-MEDIA`, `selectAudioRendition` (matches the variant's `AUDIO` group, prefers DEFAULT, then AUTOSELECT, then the first), AAC codec fallback.
- `HlsClient.js`: fetches both playlists and both init segments, and for each video segment appends the audio segment with the same sequence number right after it.  A video segment is only used once the audio playlist has it (the two playlists are not updated at the same instant), and is played without audio if the audio playlist has already moved past it.  `ENABLE_AUDIO = false` plays only the video (the audio codec is then removed from the announced codecs).
- No changes to `IovPlayer`, `MSEWrapper` or `SourceBuffer`.  `Iov` still sets `muted = true`, so the page has to unmute (see the README).

Verified (headless Chrome 159, `http://10.43.212.130:8888/rtplive/testpattern/index.m3u8`, 640x360 H.264 + AAC, 1.2 s segments): 28 s of playback with 0 stalls and 0 seeks, no console errors, every request 200 (audio and video in pairs), and the decoded audio byte count (`webkitAudioDecodedByteCount`) and decoded frames grew steadily with time.  For the same sequence number, the server's audio and video segments start within about 20 ms of each other (one AAC frame), on the same clock.

Not verified: that the audio is audibly in sync (there was no way to listen), unmuting, an audio rendition in a different codec than AAC, and servers whose audio and video segments are not cut together.

## Known follow-ups

- `IovPlayerCollection` retries failed plays with no delay (up to 100). HlsClient works around this with `FAILURE_DELAY`; a backoff in the collection would be the more general fix.
- Unrelated pre-existing bugs noticed while reading: `StreamConfiguration.destroy()` uses a nonexistent `this.logger`, `clone()` spreads an object into `factory`, `IovPlayer.events.DISPLAY_ERROR_MSG` is referenced but not defined, and `Iov.js` uses an undefined `SHOW_NEXT_VIDEO_DELAY`.
- Docs are not linked from the README yet.
