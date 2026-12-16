import {
  concatSegments,
  mergeInitSegments,
  readBoxes,
  retargetTrackId,
} from '../mp4Merge';
import {
  AAC_SAMPLE_ENTRY,
  AVC_SAMPLE_ENTRY,
  initSegment,
  mediaSegment,
} from './mp4Fixtures';

function read (bytes, box) {
  return bytes.slice(box.start, box.end);
}

function readUint32 (bytes, offset) {
  return (
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  ) >>> 0;
}

function find (bytes, ...path) {
  let boxes = readBoxes(bytes);
  let current = null;

  for (const type of path) {
    current = boxes.find((box) => box.type === type);

    if (!current) {
      return null;
    }

    boxes = readBoxes(bytes, current.start + 8, current.end);
  }

  return current;
}

describe('mp4Merge', () => {
  describe('mergeInitSegments()', () => {
    const videoInit = initSegment(1, AVC_SAMPLE_ENTRY);
    const audioInit = initSegment(1, AAC_SAMPLE_ENTRY);

    it('makes an init segment with both tracks, and renumbers the audio', () => {
      const {
        init,
        audioTrackId,
      } = mergeInitSegments(videoInit, audioInit);

      expect(audioTrackId).toBe(2);

      const topLevel = readBoxes(init).map((box) => box.type);

      expect(topLevel).toEqual([
        'ftyp',
        'moov',
      ]);

      const moov = find(init, 'moov');
      const moovChildren = readBoxes(init, moov.start + 8, moov.end);

      expect(moovChildren.map((box) => box.type)).toEqual([
        'mvhd',
        'trak',
        'trak',
        'mvex',
      ]);

      // The track ids of the two traks, from the tkhd: header (8) | version and
      // flags (4) | creation (4) | modification (4) | track id (4)
      const trackIds = moovChildren
        .filter((box) => box.type === 'trak')
        .map((trak) => {
          const tkhd = readBoxes(init, trak.start + 8, trak.end).find((box) => box.type === 'tkhd');

          return readUint32(init, tkhd.start + 20);
        });

      expect(trackIds).toEqual([
        1,
        2,
      ]);

      // The video's track is first, then the audio's
      const traks = moovChildren.filter((box) => box.type === 'trak');

      expect(Buffer.from(read(init, traks[0])).indexOf('avcC')).toBeGreaterThan(-1);
      expect(Buffer.from(read(init, traks[1])).indexOf('mp4a')).toBeGreaterThan(-1);

      // A trex for each track
      const mvex = moovChildren.find((box) => box.type === 'mvex');
      const trexes = readBoxes(init, mvex.start + 8, mvex.end);

      expect(trexes.map((box) => box.type)).toEqual([
        'trex',
        'trex',
      ]);
      expect(trexes.map((trex) => readUint32(init, trex.start + 12))).toEqual([
        1,
        2,
      ]);

      // The next track id
      const mvhd = moovChildren[0];

      expect(readUint32(init, mvhd.end - 4)).toBe(3);
    });

    it('does not change the init segments it was given', () => {
      const videoCopy = videoInit.slice();
      const audioCopy = audioInit.slice();

      mergeInitSegments(videoInit, audioInit);

      expect(videoInit).toEqual(videoCopy);
      expect(audioInit).toEqual(audioCopy);
    });

    it('numbers the audio after the highest video track', () => {
      expect(mergeInitSegments(initSegment(7, AVC_SAMPLE_ENTRY), audioInit).audioTrackId).toBe(8);
    });

    it('requires a moov (only the ftyp is given)', () => {
      expect(() => mergeInitSegments(videoInit.slice(0, 16), audioInit)).toThrow(/moov/);
    });
  });

  describe('retargetTrackId()', () => {
    it('changes the track of the fragment, in place', () => {
      const segment = mediaSegment(1, 33, [
        9,
        9,
        9,
      ]);
      const result = retargetTrackId(segment, 2);

      expect(result).toBe(segment);

      const moof = find(segment, 'moof');
      const traf = readBoxes(segment, moof.start + 8, moof.end).find((box) => box.type === 'traf');
      const tfhd = readBoxes(segment, traf.start + 8, traf.end).find((box) => box.type === 'tfhd');

      expect(readUint32(segment, tfhd.start + 12)).toBe(2);
    });

    it('changes each of the fragments of a segment', () => {
      const segment = concatSegments([
        mediaSegment(1, 1, [
          1,
        ]),
        mediaSegment(1, 2, [
          2,
        ]),
      ]);

      retargetTrackId(segment, 5);

      const trackIds = readBoxes(segment)
        .filter((box) => box.type === 'moof')
        .map((moof) => {
          const traf = readBoxes(segment, moof.start + 8, moof.end).find((box) => box.type === 'traf');
          const tfhd = readBoxes(segment, traf.start + 8, traf.end).find((box) => box.type === 'tfhd');

          return readUint32(segment, tfhd.start + 12);
        });

      expect(trackIds).toEqual([
        5,
        5,
      ]);
    });

    it('leaves everything else alone', () => {
      const segment = mediaSegment(1, 33, [
        9,
        9,
        9,
      ]);
      const original = segment.slice();

      retargetTrackId(segment, 2);

      const differences = [];

      segment.forEach((byte, index) => {
        if (byte !== original[index]) {
          differences.push(index);
        }
      });

      // Only the last byte of the 4 byte track id
      expect(differences).toHaveLength(1);
    });
  });

  describe('concatSegments()', () => {
    it('puts the segments one after the other', () => {
      expect(Array.from(concatSegments([
        new Uint8Array([
          1,
          2,
        ]),
        new Uint8Array([]),
        new Uint8Array([
          3,
        ]),
      ]))).toEqual([
        1,
        2,
        3,
      ]);
    });
  });

  describe('readBoxes()', () => {
    it('rejects a box that is too big or too small', () => {
      expect(() => readBoxes(new Uint8Array([
        0,
        0,
        0,
        99,
        0x6d,
        0x6f,
        0x6f,
        0x76,
      ]))).toThrow(/Invalid mp4 box/);
      expect(() => readBoxes(new Uint8Array([
        0,
        0,
        0,
        4,
        0x6d,
        0x6f,
        0x6f,
        0x76,
      ]))).toThrow(/Invalid mp4 box/);
    });
  });
});
