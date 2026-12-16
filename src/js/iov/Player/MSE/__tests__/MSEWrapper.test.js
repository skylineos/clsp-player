import MSEWrapper, { findMfhdSequenceNumberOffset } from '../MSEWrapper';
import MediaSource from 'MediaSource'; // Import the mocked MediaSource

describe('MSEWrapper#onVideoSegmentShown()', () => {
  let instance;

  beforeEach(async () => {
    global.window.MediaSource = MediaSource;
    instance = MSEWrapper.factory('test');
    instance.mediaSource = global.window.mediaSource;

    await instance.initialize();
    await instance.initializeSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  });

  it('stream re-init', () => {
    const emitSpy = jest.spyOn(instance, 'emit');

    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');
    instance.sourceBuffer.emit('updateend');

    expect(emitSpy).toHaveBeenCalledTimes(2);
    expect(instance.emit).toHaveBeenCalledWith(MSEWrapper.events.STREAM_FROZEN);
  });
});

// size (4) | type (4) | payload
function box (type, ...payload) {
  const body = payload.flat();
  const size = 8 + body.length;

  return [
    (size >> 24) & 0xFF,
    (size >> 16) & 0xFF,
    (size >> 8) & 0xFF,
    size & 0xFF,
    ...type.split('').map((character) => character.charCodeAt(0)),
    ...body,
  ];
}

// mfhd: version and flags (4) | sequence number (4)
function mfhd (sequenceNumber) {
  return box('mfhd', [
    0,
    0,
    0,
    0,
  ], [
    0,
    0,
    0x02,
    sequenceNumber,
  ]);
}

function moof (sequenceNumber) {
  return box('moof', mfhd(sequenceNumber), box('traf', [
    1,
    2,
    3,
    4,
  ]));
}

describe('MSEWrapper#showVideoSegment()', () => {
  let instance;

  beforeEach(async () => {
    global.window.MediaSource = MediaSource;
    instance = MSEWrapper.factory('test');
    instance.mediaSource = global.window.mediaSource;

    await instance.initialize();
    await instance.initializeSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  });

  it('overwrites the sequence number of a fragment that begins with a moof', () => {
    const segment = new Uint8Array([
      ...moof(0x4a),
      ...box('mdat', [
        9,
        9,
      ]),
    ]);

    // The well known offset
    expect(findMfhdSequenceNumberOffset(segment)).toBe(20);

    instance.sequenceNumber = 5;
    instance.showVideoSegment(segment);

    expect(Array.from(segment.slice(20, 24))).toEqual([
      0,
      0,
      0,
      5,
    ]);
    expect(instance.sequenceNumber).toBe(6);
  });

  it('overwrites the sequence number of a fragment that begins with other boxes', () => {
    const styp = box('styp', [
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
    ]);
    const segment = new Uint8Array([
      ...styp,
      ...moof(0x4a),
      ...box('mdat', [
        9,
        9,
      ]),
    ]);

    expect(findMfhdSequenceNumberOffset(segment)).toBe(styp.length + 20);

    instance.sequenceNumber = 0x01020304;
    instance.showVideoSegment(segment);

    expect(Array.from(segment.slice(styp.length + 20, styp.length + 24))).toEqual([
      1,
      2,
      3,
      4,
    ]);
    // Nothing else changed
    expect(Array.from(segment.slice(0, styp.length))).toEqual(styp);
  });

  it('leaves a fragment without a moof alone', () => {
    const original = [
      ...box('mdat', [
        1,
        2,
        3,
        4,
        5,
        6,
        7,
        8,
        9,
        10,
        11,
        12,
      ]),
    ];
    const segment = new Uint8Array(original);

    expect(findMfhdSequenceNumberOffset(segment)).toBe(-1);

    instance.sequenceNumber = 7;
    instance.showVideoSegment(segment);

    expect(Array.from(segment)).toEqual(original);
  });

  it('leaves corrupt data alone', () => {
    expect(findMfhdSequenceNumberOffset(new Uint8Array([
      0,
      0,
      0,
      0,
      0x6d,
      0x6f,
      0x6f,
      0x66,
    ]))).toBe(-1);
    expect(findMfhdSequenceNumberOffset(new Uint8Array(4))).toBe(-1);
    expect(findMfhdSequenceNumberOffset(new Uint8Array(0))).toBe(-1);
  });
});

describe('MSEWrapper#queueAgeLimitSeconds', () => {
  beforeEach(() => {
    global.window.MediaSource = MediaSource;
  });

  it('is applied to the SourceBuffer drift threshold', async () => {
    const instance = MSEWrapper.factory('test');

    instance.queueAgeLimitSeconds = 8;

    await instance.initialize();
    await instance.initializeSourceBuffer('video/mp4; codecs="avc1.42E01E"');

    expect(instance.sourceBuffer.DRIFT_THRESHOLD).toBe(8);
  });

  it('leaves the default when not set', async () => {
    const instance = MSEWrapper.factory('test');

    await instance.initialize();
    await instance.initializeSourceBuffer('video/mp4; codecs="avc1.42E01E"');

    expect(instance.sourceBuffer.DRIFT_THRESHOLD).toBe(2);
  });
});
