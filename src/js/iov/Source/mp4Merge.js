/**
 * Helpers to combine a separate video and audio fMP4 stream into one, so that
 * both can be played through the single SourceBuffer that the player uses.
 *
 * An HLS server such as mediamtx publishes audio as its own rendition: a
 * separate playlist, init segment, and segments.  Each of them describes one
 * track, and each of those tracks is usually numbered 1.  To combine them:
 *
 * - the init segments are merged into one `moov` with both tracks, and the
 *   audio track is renumbered
 * - the audio segments are renumbered the same way, and are appended directly
 *   after the video segment that covers the same time
 *
 * The timestamps in the segments are untouched, so the relative timing of the
 * audio and video is preserved.
 *
 * Only the parts of the format that are needed for that are understood.
 */

function readUint32 (bytes, offset) {
  return (
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  ) >>> 0;
}

function writeUint32 (bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xFF;
  bytes[offset + 1] = (value >>> 16) & 0xFF;
  bytes[offset + 2] = (value >>> 8) & 0xFF;
  bytes[offset + 3] = value & 0xFF;
}

function readType (bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/**
 * Read the sibling boxes between two offsets.
 *
 * @returns {{ type: string, start: number, end: number }[]}
 */
export function readBoxes (bytes, start = 0, end = bytes.length) {
  const boxes = [];
  let offset = start;

  while (offset + 8 <= end) {
    const size = readUint32(bytes, offset);

    // 0 (to the end of the file) and 1 (64 bit size) are not used by init
    // segments or fragments, and anything smaller than a header is corrupt
    if (size < 8 || offset + size > end) {
      throw new Error(`Invalid mp4 box at byte ${offset}`);
    }

    boxes.push({
      type: readType(bytes, offset + 4),
      start: offset,
      end: offset + size,
    });

    offset += size;
  }

  return boxes;
}

function children (bytes, box) {
  return readBoxes(bytes, box.start + 8, box.end);
}

function requireBox (boxes, type, description) {
  const box = boxes.find((candidate) => candidate.type === type);

  if (!box) {
    throw new Error(`The ${description} has no ${type} box`);
  }

  return box;
}

function concat (arrays) {
  const result = new Uint8Array(arrays.reduce((total, array) => total + array.length, 0));
  let offset = 0;

  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }

  return result;
}

function box (type, payload) {
  const result = new Uint8Array(8 + payload.length);

  writeUint32(result, 0, result.length);

  for (let i = 0; i < 4; i++) {
    result[4 + i] = type.charCodeAt(i);
  }

  result.set(payload, 8);

  return result;
}

// tkhd: header (8) | version and flags (4) | creation time and modification
// time (4 or 8 bytes each) | track id (4)
function getTkhdTrackIdOffset (bytes, tkhd) {
  return tkhd.start + (bytes[tkhd.start + 8] === 1
    ? 28
    : 20);
}

function readTrackId (bytes, trak) {
  const tkhd = requireBox(children(bytes, trak), 'tkhd', 'trak');

  return readUint32(bytes, getTkhdTrackIdOffset(bytes, tkhd));
}

/**
 * Merge the init segments of a video and an audio stream into one init segment
 * that has both tracks.
 *
 * @param {Uint8Array} videoInit
 * @param {Uint8Array} audioInit
 *
 * @returns {{ init: Uint8Array, audioTrackId: number }}
 *   `audioTrackId` is what the audio track was renumbered to.  The audio
 *   segments need to be given the same number, @see retargetTrackId
 */
export function mergeInitSegments (videoInit, audioInit) {
  const videoTopLevel = readBoxes(videoInit);
  const videoMoov = requireBox(videoTopLevel, 'moov', 'video init segment');
  const videoMoovChildren = children(videoInit, videoMoov);
  const videoMvhd = requireBox(videoMoovChildren, 'mvhd', 'video moov');
  const videoTraks = videoMoovChildren.filter((child) => child.type === 'trak');
  const videoMvex = requireBox(videoMoovChildren, 'mvex', 'video moov');
  const videoTrexes = children(videoInit, videoMvex).filter((child) => child.type === 'trex');

  const audioMoov = requireBox(readBoxes(audioInit), 'moov', 'audio init segment');
  const audioMoovChildren = children(audioInit, audioMoov);
  const audioTrak = requireBox(audioMoovChildren, 'trak', 'audio moov');
  const audioMvex = requireBox(audioMoovChildren, 'mvex', 'audio moov');
  const audioTrex = requireBox(children(audioInit, audioMvex), 'trex', 'audio mvex');

  const audioTrackId = Math.max(...videoTraks.map((trak) => readTrackId(videoInit, trak))) + 1;

  // Copies, so that the given init segments are not changed
  const trakBytes = videoTraks.map((trak) => videoInit.slice(trak.start, trak.end));
  const mvhdBytes = videoInit.slice(videoMvhd.start, videoMvhd.end);
  const audioTrakBytes = audioInit.slice(audioTrak.start, audioTrak.end);
  const audioTrexBytes = audioInit.slice(audioTrex.start, audioTrex.end);

  // The next_track_id is the last field of the mvhd
  writeUint32(mvhdBytes, mvhdBytes.length - 4, audioTrackId + 1);

  const audioTkhd = requireBox(children(audioTrakBytes, {
    start: 0,
    end: audioTrakBytes.length,
  }), 'tkhd', 'audio trak');

  writeUint32(audioTrakBytes, getTkhdTrackIdOffset(audioTrakBytes, audioTkhd), audioTrackId);
  // trex: header (8) | version and flags (4) | track id (4)
  writeUint32(audioTrexBytes, 12, audioTrackId);

  const ftyp = videoTopLevel.find((topLevelBox) => topLevelBox.type === 'ftyp');

  const moov = box('moov', concat([
    mvhdBytes,
    ...trakBytes,
    audioTrakBytes,
    box('mvex', concat([
      ...videoTrexes.map((trex) => videoInit.slice(trex.start, trex.end)),
      audioTrexBytes,
    ])),
  ]));

  return {
    init: concat([
      ftyp
        ? videoInit.slice(ftyp.start, ftyp.end)
        : new Uint8Array(0),
      moov,
    ]),
    audioTrackId,
  };
}

/**
 * Change the track the fragments of a media segment belong to, in place.
 *
 * @param {Uint8Array} segment
 * @param {number} trackId
 *
 * @returns {Uint8Array}
 *   the same segment
 */
export function retargetTrackId (segment, trackId) {
  for (const moof of readBoxes(segment).filter((topLevelBox) => topLevelBox.type === 'moof')) {
    for (const traf of children(segment, moof).filter((child) => child.type === 'traf')) {
      const tfhd = requireBox(children(segment, traf), 'tfhd', 'traf');

      // tfhd: header (8) | version and flags (4) | track id (4)
      writeUint32(segment, tfhd.start + 12, trackId);
    }
  }

  return segment;
}

/**
 * Put media segments one after the other, e.g. the segment of the video track,
 * followed by the segment of the audio track that covers the same time.
 *
 * @param {Uint8Array[]} segments
 *
 * @returns {Uint8Array}
 */
export function concatSegments (segments) {
  return concat(segments);
}
