import EventEmitter from '../../utils/EventEmitter';

import Conduit from '../../ClspClient/Conduit/Conduit';
import StreamConfiguration from '../StreamConfiguration';
import {
  buildMimeCodec,
  getAacCodecFromInitSegment,
  getAvcCodecFromInitSegment,
  parsePlaylist,
  selectAudioRendition,
  selectVariant,
} from './hlsPlaylist';
import {
  concatSegments,
  mergeInitSegments,
  retargetTrackId,
} from './mp4Merge';

const DEFAULT_REQUEST_TIMEOUT_SECONDS = 15;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_RETRY_DELAY_SECONDS = 1;
// How long a failed initialize or play takes to report its failure.  See
// `#failSlowly`.
const DEFAULT_FAILURE_DELAY_SECONDS = 1;
const DEFAULT_MIN_POLL_INTERVAL_SECONDS = 0.5;
const DEFAULT_FALLBACK_TARGET_DURATION_SECONDS = 4;
// How many of the newest segments to start with.  Playing only the newest
// segment leaves no cushion, so playback stalls whenever the next segment
// arrives a little late.  Two was too few: with short segments (and a separate
// audio rendition that has to arrive too) the player was starved of data.
const DEFAULT_START_SEGMENT_COUNT = 3;
// If the playlist does not advance for this many target durations, the
// source is considered stalled.
const DEFAULT_STALL_TARGET_DURATIONS = 5;

class HttpError extends Error {
  constructor (url, status) {
    super(`Request for ${url} failed with status ${status}`);

    this.status = status;
  }
}

class StalledError extends Error {}

const AUDIO_CODEC_PREFIXES = [
  'mp4a',
  'opus',
  'ac-3',
  'ec-3',
  'flac',
];

/**
 * @param {string|null} codecs
 *   e.g. `avc1.64001e,mp4a.40.2`
 *
 * @returns {string|null}
 *   the codecs without the audio ones, e.g. `avc1.64001e`
 */
function removeAudioCodecs (codecs) {
  if (!codecs) {
    return codecs;
  }

  return codecs
    .split(',')
    .map((codec) => codec.trim())
    .filter((codec) => !AUDIO_CODEC_PREFIXES.some((prefix) => codec.startsWith(prefix)))
    .join(',');
}

/**
 * Receives fMP4 segments from an HLS source (e.g. a mediamtx server) rather
 * than from a CLSP server over MQTT.
 *
 * It implements the same contract that the IovPlayer uses with the Conduit
 * (`initialize`, `play`, `stop`, `segmentUsed`, `on`, `destroy`), so that
 * everything downstream of it (the MSE wrapper, etc.) is unchanged.
 *
 * Live behavior: playback starts at the newest segments in the playlist, then
 * the playlist is polled and each new segment is emitted in order.  If the
 * player falls behind the playlist's window, it jumps to the newest segment.
 *
 * Note that it does not support LL-HLS, audio, or adaptive bitrate switching.
 */
export default class HlsClient extends EventEmitter {
  /**
   * The events that this HlsClient will emit.  These are the same as the
   * events of the Conduit so that the IovPlayer can treat both the same way.
   */
  static events = Conduit.events;

  static factory (
    logId,
    clientId,
    streamConfiguration,
  ) {
    return new HlsClient(
      logId,
      clientId,
      streamConfiguration,
    );
  }

  clientId = null;
  streamConfiguration = null;

  mediaPlaylistUrl = null;
  // Only if the audio is its own rendition, with its own playlist
  audioPlaylistUrl = null;
  // The number of the audio track in the init segment that is given to the
  // SourceBuffer, which the audio segments have to be given too
  audioTrackId = null;
  codecs = null;

  isPlaying = false;
  isReadyForSegments = false;
  pendingSegments = [];
  nextSequence = null;
  abortController = null;
  pollTimeout = null;
  targetDuration = DEFAULT_FALLBACK_TARGET_DURATION_SECONDS;

  REQUEST_TIMEOUT = DEFAULT_REQUEST_TIMEOUT_SECONDS;
  MAX_CONSECUTIVE_FAILURES = DEFAULT_MAX_CONSECUTIVE_FAILURES;
  RETRY_DELAY = DEFAULT_RETRY_DELAY_SECONDS;
  FAILURE_DELAY = DEFAULT_FAILURE_DELAY_SECONDS;
  STALL_TARGET_DURATIONS = DEFAULT_STALL_TARGET_DURATIONS;
  START_SEGMENT_COUNT = DEFAULT_START_SEGMENT_COUNT;
  // Set to false to play only the video of a stream that also has audio
  ENABLE_AUDIO = true;
  // Seconds.  By default, derived from the playlist's target duration.  These
  // can be overridden, for example in tests.
  POLL_INTERVAL = null;
  STALL_TIMEOUT = null;

  constructor (
    logId,
    clientId,
    streamConfiguration,
  ) {
    super(logId);

    if (!clientId) {
      throw new Error('clientId is required to construct a new HlsClient instance.');
    }

    if (!StreamConfiguration.isStreamConfiguration(streamConfiguration) || !streamConfiguration.isHls) {
      throw new Error('An HLS streamConfiguration is required to construct a new HlsClient instance.');
    }

    this.clientId = clientId;
    this.streamConfiguration = streamConfiguration;
  }

  /**
   * Set how many of the newest segments to start with, which is also the
   * cushion (in segments) kept against late segments.  More is more resilient
   * and has a longer delay behind live.
   *
   * @param {number} count
   */
  setBufferSegments (count) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`hlsBufferSegments must be a whole number of segments, 1 or greater, but got ${count}`);
    }

    this.START_SEGMENT_COUNT = count;
  }

  get pollIntervalSeconds () {
    return this.POLL_INTERVAL !== null
      ? this.POLL_INTERVAL
      : Math.max(DEFAULT_MIN_POLL_INTERVAL_SECONDS, this.targetDuration / 2);
  }

  get stallTimeoutSeconds () {
    return this.STALL_TIMEOUT !== null
      ? this.STALL_TIMEOUT
      : this.targetDuration * this.STALL_TARGET_DURATIONS;
  }

  /**
   * How far (in seconds) the video can be behind the end of the buffer before
   * the IovPlayer seeks forward.  The normal cushion is START_SEGMENT_COUNT
   * segments, so this is a couple of segments more than that, which means the
   * player has stopped for a while, e.g. in a background tab.
   */
  get driftThresholdSeconds () {
    return this.targetDuration * (this.START_SEGMENT_COUNT + 2);
  }

  /**
   * When the IovPlayer seeks forward because of drift, it seeks to this many
   * seconds before the end of the buffer, rather than to its very end, so that
   * there is still a cushion against a late segment.
   */
  get liveEdgeOffsetSeconds () {
    return this.targetDuration * this.START_SEGMENT_COUNT;
  }

  /**
   * The SourceBuffer drops queued segments older than this.  Must be longer
   * than a segment, since the segments arrive in bursts after a poll.
   */
  get queueAgeLimitSeconds () {
    return Math.max(2, this.targetDuration * 2);
  }

  /**
   * Fetch the entry playlist, which is where the server may mint a session,
   * and find the media playlist to play.
   */
  async initialize () {
    if (this.isDestroyed) {
      throw new Error('Tried to initialize while destroyed');
    }

    this.abortController = new AbortController();

    try {
      const entryUrl = this.streamConfiguration.playlistUrl;
      const { text, url } = await this.#fetchText(entryUrl);
      const playlist = parsePlaylist(text, url);

      this.audioPlaylistUrl = null;

      if (playlist.isMaster) {
        const variant = selectVariant(playlist.variants);
        const audioRendition = this.ENABLE_AUDIO
          ? selectAudioRendition(playlist.mediaRenditions, variant)
          : null;

        this.mediaPlaylistUrl = variant.uri;
        this.audioPlaylistUrl = audioRendition
          ? audioRendition.uri
          : null;
        this.codecs = variant.codecs;

        // The variant's codecs include those of its audio group, which the
        // SourceBuffer must not expect if the audio is not going to be played
        if (variant.audioGroup && !this.audioPlaylistUrl) {
          this.codecs = removeAudioCodecs(variant.codecs);
        }
      }
      else {
        this.mediaPlaylistUrl = url;
        this.codecs = null;
      }
    }
    catch (error) {
      await this.#failSlowly(error);
    }
  }

  /**
   * Fetch the initial media playlist and the init segment, then start
   * receiving segments from near the live edge.
   *
   * @returns {Promise<{ mimeCodec: string, moov: Uint8Array }>}
   */
  async play () {
    if (this.isDestroyed) {
      throw new Error('Tried to play while destroyed');
    }

    if (!this.mediaPlaylistUrl) {
      throw new Error('Tried to play before initializing!');
    }

    if (this.isPlaying) {
      throw new Error('Tried to play while already playing!');
    }

    this.logger.info('play');

    if (!this.abortController || this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }

    try {
      const playlists = await this.#fetchPlaylists();

      this.targetDuration = playlists.video.targetDuration || DEFAULT_FALLBACK_TARGET_DURATION_SECONDS;

      const [
        videoInit,
        audioInit,
      ] = await Promise.all([
        this.#fetchBytes(playlists.video.mapUri),
        playlists.audio
          ? this.#fetchBytes(playlists.audio.mapUri)
          : null,
      ]);

      let moov = videoInit;
      let codecs = this.codecs || getAvcCodecFromInitSegment(videoInit);

      this.audioTrackId = null;

      if (audioInit) {
        // The audio is separate from the video, so it is combined into one
        // init segment, with both tracks, for the one SourceBuffer
        const merged = mergeInitSegments(videoInit, audioInit);

        moov = merged.init;
        this.audioTrackId = merged.audioTrackId;

        if (!this.codecs) {
          const audioCodec = getAacCodecFromInitSegment(audioInit);

          codecs = codecs && audioCodec
            ? `${codecs},${audioCodec}`
            : null;
        }
      }

      if (!codecs) {
        throw new Error('Unable to determine the codec of the stream.  The master playlist has no CODECS and the init segment has no avcC box');
      }

      this.isPlaying = true;
      this.isReadyForSegments = false;
      this.pendingSegments = [];
      this.nextSequence = null;

      this.#schedulePoll(0, playlists, 0);

      return {
        mimeCodec: buildMimeCodec(codecs),
        moov,
      };
    }
    catch (error) {
      await this.#failSlowly(error);
    }
  }

  /**
   * The IovPlayer calls this after the init segment was appended to the
   * SourceBuffer.  Segments that were received before then are held, rather
   * than dropped, because they are several seconds long.
   */
  onReadyForSegments () {
    this.isReadyForSegments = true;

    const pendingSegments = this.pendingSegments;

    this.pendingSegments = [];

    for (const payloadBytes of pendingSegments) {
      this.emit(HlsClient.events.VIDEO_SEGMENT_RECEIVED, { payloadBytes });
    }
  }

  async stop () {
    this.logger.info('stop');

    this.isPlaying = false;
    this.isReadyForSegments = false;
    this.pendingSegments = [];

    clearTimeout(this.pollTimeout);
    this.pollTimeout = null;

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  // There is no router to report bytes to
  segmentUsed () {}

  /**
   * Fetch and check the media playlist of the video, and of the audio if it is
   * a separate rendition.
   *
   * @returns {Promise<{ video: object, audio: object|null }>}
   */
  async #fetchPlaylists () {
    const [
      video,
      audio,
    ] = await Promise.all([
      this.#fetchMediaPlaylist(this.mediaPlaylistUrl, 'video'),
      this.audioPlaylistUrl
        ? this.#fetchMediaPlaylist(this.audioPlaylistUrl, 'audio')
        : null,
    ]);

    return {
      video,
      audio,
    };
  }

  async #fetchMediaPlaylist (playlistUrl, description) {
    const { text, url } = await this.#fetchText(playlistUrl);
    const playlist = parsePlaylist(text, url);

    if (playlist.isMaster) {
      throw new Error(`Expected a media playlist for the ${description}, but got a master playlist`);
    }

    if (!playlist.mapUri) {
      throw new Error(`The ${description} media playlist has no #EXT-X-MAP init segment, so it cannot be played as fMP4`);
    }

    if (playlist.segments.length === 0) {
      throw new Error(`The ${description} media playlist has no segments yet`);
    }

    return playlist;
  }

  /**
   * Fail after a delay.
   *
   * The IovPlayerCollection retries a failed initialize / play right away, up
   * to 100 times.  A CLSP server that can't be reached takes a while to time
   * out, but an HTTP request that fails does so almost immediately, so without
   * a delay all of the retries would be used up in an instant, before a server
   * that is restarting is back.
   */
  async #failSlowly (error) {
    if (!this.isDestroyed && !(this.abortController && this.abortController.signal.aborted)) {
      await new Promise((resolve) => setTimeout(resolve, this.FAILURE_DELAY * 1000));
    }

    throw error;
  }

  /**
   * Schedule the next iteration of the polling loop
   *
   * @param {number} delaySeconds
   * @param {object|null} playlists
   *   if given, the video and audio playlists to process instead of fetching
   *   them
   * @param {number} failures
   *   the number of consecutive failures so far
   * @param {number} lastAdvancedAt
   *   when (ms) the last new segment was received, for stall detection
   */
  #schedulePoll (delaySeconds, playlists = null, failures = 0, lastAdvancedAt = Date.now()) {
    if (!this.isPlaying) {
      return;
    }

    this.pollTimeout = setTimeout(() => {
      this.#poll(playlists, failures, lastAdvancedAt);
    }, delaySeconds * 1000);
  }

  async #poll (initialPlaylists, failures, lastAdvancedAt) {
    if (!this.isPlaying || this.isDestroyed) {
      return;
    }

    const signal = this.abortController.signal;

    try {
      const playlists = initialPlaylists || await this.#fetchPlaylists();

      for (const segment of this.#selectSegments(playlists)) {
        const payloadBytes = await this.#fetchSegment(segment);

        if (!this.isPlaying || signal.aborted) {
          return;
        }

        this.nextSequence = segment.video.sequence + 1;
        lastAdvancedAt = Date.now();

        this.#deliver(payloadBytes);
      }

      if (Date.now() - lastAdvancedAt > this.stallTimeoutSeconds * 1000) {
        throw new StalledError(`The playlist has not advanced in over ${this.stallTimeoutSeconds} seconds`);
      }

      this.#schedulePoll(
        this.pollIntervalSeconds,
        null,
        0,
        lastAdvancedAt,
      );
    }
    catch (error) {
      if (!this.isPlaying || signal.aborted) {
        // The poll was cancelled by stop() / destroy()
        return;
      }

      this.logger.warn(`Error while polling the HLS source: ${error.message}`);

      // A 401/403/404 will not fix itself by retrying - for example, the
      // server's session no longer exists, which requires starting over from
      // the entry playlist, which is what recreating the player does.
      const isFatal = (error instanceof HttpError && [
        401,
        403,
        404,
      ].includes(error.status)) ||
        error instanceof StalledError;

      if (isFatal || failures + 1 >= this.MAX_CONSECUTIVE_FAILURES) {
        this.isPlaying = false;

        this.emit(HlsClient.events.RECONNECT_FAILURE, { error });

        return;
      }

      this.#schedulePoll(this.RETRY_DELAY, null, failures + 1, lastAdvancedAt);
    }
  }

  /**
   * Decide which segments still need to be fetched.
   *
   * @returns {{ video: object, audio: object|null }[]}
   *   The video segments, with the audio segment that covers the same time (the
   *   one with the same sequence number) if the audio is a separate rendition
   */
  #selectSegments (playlists) {
    const audioSegments = playlists.audio
      ? playlists.audio.segments
      : null;

    // The audio and video playlists are not updated at the same moment.  A
    // video segment can be used once the audio that goes with it is available,
    // so those that the audio has not caught up with are left for the next poll.
    const segments = playlists.video.segments
      .filter((segment) => {
        return !audioSegments || segment.sequence <= audioSegments[audioSegments.length - 1].sequence;
      })
      .map((segment) => ({
        video: segment,
        audio: audioSegments
          ? audioSegments.find((audioSegment) => audioSegment.sequence === segment.sequence) || null
          : null,
      }));

    if (segments.length === 0) {
      return [];
    }

    const oldest = segments[0].video.sequence;
    const newest = segments[segments.length - 1].video.sequence;

    // First poll: start near the live edge
    if (this.nextSequence === null) {
      return segments.slice(-Math.max(1, this.START_SEGMENT_COUNT));
    }

    // The source restarted its numbering, or we fell behind the window
    if (this.nextSequence < oldest || this.nextSequence > newest + 1) {
      this.logger.warn(`Segment ${this.nextSequence} is not in the playlist (${oldest}-${newest}), jumping to the live edge`);

      return [
        segments[segments.length - 1],
      ];
    }

    return segments.filter((segment) => segment.video.sequence >= this.nextSequence);
  }

  /**
   * Fetch a video segment, and its audio segment if there is one, which is put
   * right after it, as a single segment for the SourceBuffer.
   */
  async #fetchSegment (segment) {
    if (this.audioTrackId === null) {
      return this.#fetchBytes(segment.video.uri);
    }

    if (!segment.audio) {
      // The audio playlist has moved past this video segment
      this.logger.warn(`There is no audio for segment ${segment.video.sequence}, playing it without`);

      return this.#fetchBytes(segment.video.uri);
    }

    const [
      video,
      audio,
    ] = await Promise.all([
      this.#fetchBytes(segment.video.uri),
      this.#fetchBytes(segment.audio.uri),
    ]);

    return concatSegments([
      video,
      retargetTrackId(audio, this.audioTrackId),
    ]);
  }

  #deliver (payloadBytes) {
    if (!this.isReadyForSegments) {
      // Only the newest are of any value for a live stream
      this.pendingSegments.push(payloadBytes);
      this.pendingSegments = this.pendingSegments.slice(-Math.max(1, this.START_SEGMENT_COUNT));
      return;
    }

    this.emit(HlsClient.events.VIDEO_SEGMENT_RECEIVED, { payloadBytes });
  }

  /**
   * Fetch a url and read its body.  The request is cancelled if stop() is
   * called or if it takes longer than the timeout, whichever happens first.
   *
   * @param {string} url
   * @param {function} readBody
   *   Receives the response, and returns a promise of its body
   */
  async #fetchAndRead (url, readBody) {
    const controller = new AbortController();
    const parentSignal = this.abortController && this.abortController.signal;
    const onParentAbort = () => controller.abort();

    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort();
      }

      parentSignal.addEventListener('abort', onParentAbort);
    }

    const timeout = setTimeout(() => controller.abort(), this.REQUEST_TIMEOUT * 1000);

    try {
      // Note that custom request headers (and the `cache` option, which adds
      // them) are deliberately not used, as they would require a CORS preflight
      // that servers like mediamtx only partially allow.
      const response = await fetch(url, { signal: controller.signal });

      if (!response.ok) {
        throw new HttpError(url, response.status);
      }

      return {
        body: await readBody(response),
        // The final url, after any redirects, is the base for relative URIs
        url: response.url || url,
      };
    }
    finally {
      clearTimeout(timeout);

      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  async #fetchText (url) {
    const { body, url: finalUrl } = await this.#fetchAndRead(url, (response) => response.text());

    return {
      text: body,
      url: finalUrl,
    };
  }

  async #fetchBytes (url) {
    const { body } = await this.#fetchAndRead(url, async (response) => {
      return new Uint8Array(await response.arrayBuffer());
    });

    return body;
  }

  async _destroy () {
    await this.stop();

    this.streamConfiguration = null;
    this.mediaPlaylistUrl = null;

    await super._destroy();
  }
}
