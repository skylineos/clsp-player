/**
 * Builders for tiny, but structurally valid, init segments and fragments to be
 * used in tests.
 */

export function uint32 (value) {
  return [
    (value >>> 24) & 0xFF,
    (value >>> 16) & 0xFF,
    (value >>> 8) & 0xFF,
    value & 0xFF,
  ];
}

export function box (type, ...payload) {
  const body = payload.flat();

  return [
    ...uint32(8 + body.length),
    ...type.split('').map((character) => character.charCodeAt(0)),
    ...body,
  ];
}

// version 0: 108 bytes, the last 4 are the next track id
function mvhd (nextTrackId) {
  return box('mvhd', new Array(96).fill(0), uint32(nextTrackId));
}

// version 0: 92 bytes, version and flags (4), creation and modification (8),
// track id (4)
function tkhd (trackId) {
  return box('tkhd', [
    0,
    0,
    0,
    3,
  ], uint32(0), uint32(0), uint32(trackId), new Array(68).fill(0));
}

function trex (trackId) {
  return box('trex', [
    0,
    0,
    0,
    0,
  ], uint32(trackId), new Array(16).fill(0));
}

/**
 * @param {number} trackId
 * @param {number[]} sampleEntry
 *   something to identify the track by, e.g. a codec configuration box
 */
export function initSegment (trackId, sampleEntry) {
  return new Uint8Array([
    ...box('ftyp', [
      105,
      115,
      111,
      109,
    ], uint32(1)),
    ...box(
      'moov',
      mvhd(trackId + 1),
      box('trak', tkhd(trackId), box('mdia', sampleEntry)),
      box('mvex', trex(trackId)),
    ),
  ]);
}

// An avcC box that declares profile 0x4d, compatibility 0x00, level 0x29
export const AVC_SAMPLE_ENTRY = box('avcC', [
  1,
  0x4d,
  0x00,
  0x29,
]);

export const AAC_SAMPLE_ENTRY = box('mp4a', [
  0,
  0,
  0,
  0,
]);

export function mediaSegment (trackId, sequenceNumber, payload) {
  return new Uint8Array([
    ...box(
      'moof',
      box('mfhd', [
        0,
        0,
        0,
        0,
      ], uint32(sequenceNumber)),
      box('traf', box('tfhd', [
        0,
        2,
        0,
        0,
      ], uint32(trackId)), box('tfdt', [
        0,
        0,
        0,
        0,
      ], uint32(0))),
    ),
    ...box('mdat', payload),
  ]);
}
