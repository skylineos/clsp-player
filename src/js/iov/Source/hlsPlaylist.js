/**
 * Pure helpers for reading the HLS (fMP4) playlists and init segments that are
 * needed to play an HLS source.  Nothing in here touches the network or the DOM.
 *
 * Only the subset of the HLS spec that is required to live-play a single,
 * muxed, fMP4 rendition is understood.
 */

const ATTRIBUTE_REGEX = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;

/**
 * Parse an HLS attribute list, e.g. `BANDWIDTH=123,CODECS="avc1.4d0029"`
 *
 * @param {string} attributeList
 *
 * @returns {Object.<string, string>}
 *   The attribute values.  Quoted values are returned without their quotes.
 */
export function parseAttributes (attributeList) {
  const attributes = {};

  for (const match of attributeList.matchAll(ATTRIBUTE_REGEX)) {
    const key = match[1];
    const rawValue = match[2];

    attributes[key] = rawValue.startsWith('"')
      ? rawValue.slice(1, -1)
      : rawValue;
  }

  return attributes;
}

/**
 * Resolve a (potentially relative) playlist URI against the url of the playlist
 * that contained it.  The query string is preserved, which matters because some
 * servers (e.g. mediamtx) put a session token in it.
 *
 * @param {string} uri
 * @param {string} baseUrl
 *
 * @returns {string}
 */
export function resolveUri (uri, baseUrl) {
  return new URL(uri, baseUrl).href;
}

/**
 * Parse a master or media playlist.
 *
 * @param {string} text
 *   The playlist text
 * @param {string} baseUrl
 *   The url the playlist was fetched from, which is used to resolve the
 *   relative URIs it contains
 *
 * @returns {{
 *   isMaster: boolean,
 *   variants: { uri: string, bandwidth: number, codecs: string|null, resolution: string|null }[],
 *   targetDuration: number|null,
 *   mediaSequence: number,
 *   mapUri: string|null,
 *   segments: { sequence: number, uri: string, duration: number, discontinuity: boolean }[],
 *   isEnded: boolean,
 * }}
 */
export function parsePlaylist (text, baseUrl) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('#EXTM3U')) {
    throw new Error('Not a valid HLS playlist: missing #EXTM3U header');
  }

  const playlist = {
    isMaster: false,
    variants: [],
    targetDuration: null,
    mediaSequence: 0,
    mapUri: null,
    segments: [],
    isEnded: false,
  };

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  let pendingVariant = null;
  let pendingDuration = null;
  let pendingDiscontinuity = false;
  let nextSequence = null;

  for (const line of lines) {
    if (line.startsWith('#')) {
      const separatorIndex = line.indexOf(':');
      const tag = separatorIndex === -1
        ? line
        : line.slice(0, separatorIndex);
      const value = separatorIndex === -1
        ? ''
        : line.slice(separatorIndex + 1);

      switch (tag) {
        case '#EXT-X-STREAM-INF': {
          const attributes = parseAttributes(value);

          playlist.isMaster = true;
          pendingVariant = {
            bandwidth: parseInt(attributes.BANDWIDTH, 10) || 0,
            codecs: attributes.CODECS || null,
            resolution: attributes.RESOLUTION || null,
          };
          break;
        }
        case '#EXT-X-TARGETDURATION':
          playlist.targetDuration = parseInt(value, 10);
          break;
        case '#EXT-X-MEDIA-SEQUENCE':
          playlist.mediaSequence = parseInt(value, 10) || 0;
          break;
        case '#EXT-X-MAP': {
          const { URI } = parseAttributes(value);

          if (URI) {
            playlist.mapUri = resolveUri(URI, baseUrl);
          }
          break;
        }
        case '#EXTINF':
          pendingDuration = parseFloat(value);
          break;
        case '#EXT-X-DISCONTINUITY':
          pendingDiscontinuity = true;
          break;
        case '#EXT-X-ENDLIST':
          playlist.isEnded = true;
          break;
        default:
          // Other tags are not needed to live-play a single fMP4 rendition
          break;
      }

      continue;
    }

    // A non-tag line is a URI, which belongs to the preceding tag
    if (pendingVariant) {
      playlist.variants.push({
        ...pendingVariant,
        uri: resolveUri(line, baseUrl),
      });

      pendingVariant = null;
      continue;
    }

    if (pendingDuration !== null) {
      if (nextSequence === null) {
        nextSequence = playlist.mediaSequence;
      }

      playlist.segments.push({
        sequence: nextSequence++,
        uri: resolveUri(line, baseUrl),
        duration: pendingDuration,
        discontinuity: pendingDiscontinuity,
      });

      pendingDuration = null;
      pendingDiscontinuity = false;
    }
  }

  return playlist;
}

/**
 * Choose the variant to play from a master playlist.  Without adaptive bitrate
 * switching, the highest bandwidth variant is used.
 *
 * @param {object[]} variants
 *   `playlist.variants` from `parsePlaylist`
 *
 * @returns {object}
 */
export function selectVariant (variants) {
  if (!variants || variants.length === 0) {
    throw new Error('The master playlist does not contain any variants');
  }

  return variants.reduce((best, variant) => {
    return variant.bandwidth > best.bandwidth
      ? variant
      : best;
  });
}

/**
 * Find the codec string of the AVC (H.264) track in an fMP4 init segment by
 * reading its `avcC` box, e.g. `avc1.4d0029`.  This is only a fallback for when
 * the master playlist does not declare `CODECS`.
 *
 * @param {Uint8Array} initSegment
 *
 * @returns {string|null}
 *   null if there is no avcC box
 */
export function getAvcCodecFromInitSegment (initSegment) {
  // The avcC box is: size (4) | 'avcC' | version (1) | profile (1) |
  // profile compatibility (1) | level (1) | ...
  for (let i = 4; i + 8 <= initSegment.length; i++) {
    if (
      initSegment[i] === 0x61 && // a
      initSegment[i + 1] === 0x76 && // v
      initSegment[i + 2] === 0x63 && // c
      initSegment[i + 3] === 0x43 // C
    ) {
      const hex = (byte) => byte.toString(16).padStart(2, '0');

      return `avc1.${hex(initSegment[i + 5])}${hex(initSegment[i + 6])}${hex(initSegment[i + 7])}`;
    }
  }

  return null;
}

/**
 * @param {string} codecs
 *   e.g. `avc1.4d0029`
 *
 * @returns {string}
 *   e.g. `video/mp4; codecs="avc1.4d0029"`
 */
export function buildMimeCodec (codecs) {
  return `video/mp4; codecs="${codecs}"`;
}
