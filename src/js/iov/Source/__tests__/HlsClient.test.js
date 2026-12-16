import HlsClient from '../HlsClient';
import StreamConfiguration from '../../StreamConfiguration';
import { readBoxes } from '../mp4Merge';
import {
  AAC_SAMPLE_ENTRY,
  AVC_SAMPLE_ENTRY,
  initSegment,
  mediaSegment,
} from './mp4Fixtures';

const BASE = 'http://host:8888/frontyard';

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4528868,CODECS="avc1.4d0029",RESOLUTION=1280x960
video1_stream.m3u8?session=abc
`;

function mediaPlaylist (firstSequence, count, prefix = '', initName = 'init.mp4') {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:10',
    '#EXT-X-TARGETDURATION:4',
    `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`,
    `#EXT-X-MAP:URI="${initName}?session=abc"`,
  ];

  for (let i = 0; i < count; i++) {
    lines.push('#EXTINF:3.7,');
    lines.push(`${prefix}seg${firstSequence + i}.mp4?session=abc`);
  }

  return lines.join('\n');
}

// Resolves once the condition is true.  Real timers are used because the babel
// corejs3 transform replaces `setTimeout` and `Date.now` with copies that jest's
// fake timers cannot control.
async function waitFor (condition, timeoutMs = 2000) {
  const startedAt = Date.now();

  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for the condition');
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ok (body) {
  return {
    ok: true,
    status: 200,
    text: async () => body,
    arrayBuffer: async () => body,
  };
}

function bytes (...values) {
  return new Uint8Array(values).buffer;
}

describe('HlsClient', () => {
  let client;
  let responses;
  let requested;
  let received;

  // `responses` maps a url path (with query) to a response or a function
  // that returns one
  function respond (path, response) {
    responses[`${BASE}/${path}`] = response;
  }

  function createClient () {
    client = HlsClient.factory(
      'test',
      'client-id',
      StreamConfiguration.fromUrl(`${BASE}/`),
    );

    client.on(HlsClient.events.VIDEO_SEGMENT_RECEIVED, ({ payloadBytes }) => {
      received.push(Array.from(payloadBytes));
    });
  }

  beforeEach(() => {
    responses = {};
    requested = [];
    received = [];

    global.fetch = jest.fn(async (url) => {
      requested.push(url);

      const response = responses[url];

      if (!response) {
        return {
          ok: false,
          status: 404,
        };
      }

      return typeof response === 'function'
        ? response()
        : response;
    });

    respond('index.m3u8', ok(MASTER));
    respond('video1_stream.m3u8?session=abc', ok(mediaPlaylist(10, 3)));
    respond('init.mp4?session=abc', ok(bytes(1, 2, 3)));
    respond('seg10.mp4?session=abc', ok(bytes(10)));
    respond('seg11.mp4?session=abc', ok(bytes(11)));
    respond('seg12.mp4?session=abc', ok(bytes(12)));

    createClient();

    // Short intervals, so the tests do not have to wait for seconds
    client.POLL_INTERVAL = 0.02;
    client.RETRY_DELAY = 0.01;
    client.FAILURE_DELAY = 0.01;
    // Most tests start with just the newest segment, to keep them simple
    client.START_SEGMENT_COUNT = 1;
  });

  afterEach(async () => {
    await client.destroy();

    delete global.fetch;
  });

  it('plays from the entry playlist, returning the mimeCodec and the init segment', async () => {
    await client.initialize();

    const { mimeCodec, moov } = await client.play();

    expect(mimeCodec).toBe('video/mp4; codecs="avc1.4d0029"');
    expect(Array.from(moov)).toEqual([
      1,
      2,
      3,
    ]);
    // The session query string is preserved on every request
    expect(requested).toEqual([
      `${BASE}/index.m3u8`,
      `${BASE}/video1_stream.m3u8?session=abc`,
      `${BASE}/init.mp4?session=abc`,
    ]);
  });

  it('starts at the newest segment, and holds it until ready for segments', async () => {
    await client.initialize();
    await client.play();

    await waitFor(() => requested.includes(`${BASE}/seg12.mp4?session=abc`));

    expect(requested).not.toContain(`${BASE}/seg10.mp4?session=abc`);
    expect(requested).not.toContain(`${BASE}/seg11.mp4?session=abc`);
    expect(received).toEqual([]);

    client.onReadyForSegments();

    expect(received).toEqual([
      [
        12,
      ],
    ]);
  });

  it('starts with the newest segments, oldest first, according to START_SEGMENT_COUNT', async () => {
    client.START_SEGMENT_COUNT = 2;

    await client.initialize();
    await client.play();

    await waitFor(() => client.pendingSegments.length === 2);

    expect(requested).not.toContain(`${BASE}/seg10.mp4?session=abc`);
    expect(received).toEqual([]);

    client.onReadyForSegments();

    expect(received).toEqual([
      [
        11,
      ],
      [
        12,
      ],
    ]);
  });

  it('uses 3 segments as the default start', () => {
    expect(HlsClient.factory(
      'test',
      'client-id',
      StreamConfiguration.fromUrl(`${BASE}/`),
    ).START_SEGMENT_COUNT).toBe(3);
  });

  it('can be given the number of buffer segments, which must be a whole number of 1 or more', () => {
    client.setBufferSegments(4);
    expect(client.START_SEGMENT_COUNT).toBe(4);
    expect(client.liveEdgeOffsetSeconds).toBe(client.targetDuration * 4);
    expect(client.driftThresholdSeconds).toBe(client.targetDuration * 6);

    [
      0,
      -1,
      2.5,
      NaN,
      Infinity,
      '3',
      null,
      undefined,
    ].forEach((invalid) => {
      expect(() => client.setBufferSegments(invalid)).toThrow('hlsBufferSegments');
    });
  });

  it('emits segments immediately once ready, only once each, in order', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    expect(received).toEqual([
      [
        12,
      ],
    ]);

    // The playlist advances by two segments
    respond('video1_stream.m3u8?session=abc', ok(mediaPlaylist(11, 4)));
    respond('seg13.mp4?session=abc', ok(bytes(13)));
    respond('seg14.mp4?session=abc', ok(bytes(14)));

    await waitFor(() => received.length === 3);

    // Nothing new, so nothing is fetched or emitted again
    await sleep(100);

    expect(received).toEqual([
      [
        12,
      ],
      [
        13,
      ],
      [
        14,
      ],
    ]);
    expect(requested.filter((url) => url.includes('seg13'))).toHaveLength(1);
  });

  it('jumps to the newest segment after falling behind the playlist window', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    respond('video1_stream.m3u8?session=abc', ok(mediaPlaylist(20, 3)));
    respond('seg22.mp4?session=abc', ok(bytes(22)));

    await waitFor(() => received.length === 2);

    expect(received).toEqual([
      [
        12,
      ],
      [
        22,
      ],
    ]);
    expect(requested).not.toContain(`${BASE}/seg20.mp4?session=abc`);
  });

  it('retries transient failures', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    const emitted = jest.fn();
    client.on(HlsClient.events.RECONNECT_FAILURE, emitted);

    // Fails once, then recovers
    let failures = 0;

    respond('video1_stream.m3u8?session=abc', () => {
      if (failures++ < 1) {
        return {
          ok: false,
          status: 500,
        };
      }

      return ok(mediaPlaylist(11, 4));
    });
    respond('seg13.mp4?session=abc', ok(bytes(13)));
    respond('seg14.mp4?session=abc', ok(bytes(14)));

    await waitFor(() => received.length === 3);

    expect(failures).toBeGreaterThan(1);
    expect(emitted).not.toHaveBeenCalled();
    expect(received).toEqual([
      [
        12,
      ],
      [
        13,
      ],
      [
        14,
      ],
    ]);
  });

  it('emits RECONNECT_FAILURE after repeated failures', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    const emitted = jest.fn();
    client.on(HlsClient.events.RECONNECT_FAILURE, emitted);

    respond('video1_stream.m3u8?session=abc', {
      ok: false,
      status: 500,
    });

    await waitFor(() => emitted.mock.calls.length > 0);

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0].error.status).toBe(500);

    // Exactly the allowed number of attempts were made
    expect(requested.filter((url) => url.includes('video1_stream.m3u8'))).toHaveLength(1 + 3);

    // And it stopped
    await sleep(100);

    expect(emitted).toHaveBeenCalledTimes(1);
  });

  it('emits RECONNECT_FAILURE right away when the session is gone', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    const emitted = jest.fn();
    client.on(HlsClient.events.RECONNECT_FAILURE, emitted);

    respond('video1_stream.m3u8?session=abc', {
      ok: false,
      status: 401,
    });

    await waitFor(() => emitted.mock.calls.length > 0);

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0].error.status).toBe(401);
    expect(requested.filter((url) => url.includes('video1_stream.m3u8'))).toHaveLength(1 + 1);
  });

  it('emits RECONNECT_FAILURE when the playlist stops advancing', async () => {
    client.STALL_TIMEOUT = 0.15;

    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    const emitted = jest.fn();
    client.on(HlsClient.events.RECONNECT_FAILURE, emitted);

    // The playlist never advances
    await waitFor(() => emitted.mock.calls.length > 0);

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(received).toEqual([
      [
        12,
      ],
    ]);
  });

  it('stops polling when stopped', async () => {
    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => received.length === 1);

    await client.stop();

    const requestCount = requested.length;

    await sleep(100);

    expect(requested).toHaveLength(requestCount);
  });

  it('does not emit a segment that finishes downloading after being stopped', async () => {
    let finishSegment;

    respond('seg12.mp4?session=abc', () => new Promise((resolve) => {
      finishSegment = () => resolve(ok(bytes(12)));
    }));

    await client.initialize();
    await client.play();
    client.onReadyForSegments();

    await waitFor(() => finishSegment);
    await client.stop();

    finishSegment();

    await sleep(50);

    expect(received).toEqual([]);
  });

  it('can be played again after being stopped', async () => {
    await client.initialize();
    await client.play();
    await client.stop();

    const { moov } = await client.play();

    expect(Array.from(moov)).toEqual([
      1,
      2,
      3,
    ]);
  });

  it('derives the codec from the init segment when the master has no CODECS', async () => {
    respond('index.m3u8', ok('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvideo1_stream.m3u8?session=abc\n'));
    respond('init.mp4?session=abc', ok(new Uint8Array([
      0,
      0,
      0,
      0x10,
      0x61,
      0x76,
      0x63,
      0x43,
      0x01,
      0x64,
      0x00,
      0x1f,
      0xff,
      0xe1,
      0,
      0,
    ]).buffer));

    await client.initialize();

    const { mimeCodec } = await client.play();

    expect(mimeCodec).toBe('video/mp4; codecs="avc1.64001f"');
  });

  it('plays a media playlist given directly', async () => {
    respond('index.m3u8', ok(mediaPlaylist(10, 3)));

    await client.initialize();

    await expect(client.play()).rejects.toThrow(/codec/);
  });

  it('refuses a stream without an init segment', async () => {
    respond('video1_stream.m3u8?session=abc', ok('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:3.7,\nseg1.mp4\n'));

    await client.initialize();

    await expect(client.play()).rejects.toThrow(/EXT-X-MAP/);
  });

  it('takes FAILURE_DELAY to fail to initialize, to pace the retries of its caller', async () => {
    client.FAILURE_DELAY = 0.15;
    respond('index.m3u8', {
      ok: false,
      status: 503,
    });

    const startedAt = Date.now();

    await expect(client.initialize()).rejects.toThrow(/503/);

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
  });

  it('takes FAILURE_DELAY to fail to play', async () => {
    client.FAILURE_DELAY = 0.15;

    await client.initialize();

    respond('video1_stream.m3u8?session=abc', {
      ok: false,
      status: 401,
    });

    const startedAt = Date.now();

    await expect(client.play()).rejects.toThrow(/401/);

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
  });

  it('does not delay failing when it was misused', async () => {
    client.FAILURE_DELAY = 5;

    await expect(client.play()).rejects.toThrow(/before initializing/);
  });

  describe('with a separate audio rendition', () => {
    const MASTER_WITH_AUDIO = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a",DEFAULT=YES,URI="audio_stream.m3u8?session=abc"
#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001e,mp4a.40.2",AUDIO="audio"
video1_stream.m3u8?session=abc
`;

    function respondWithAudio (videoFirst, videoCount, audioFirst, audioCount) {
      respond('index.m3u8', ok(MASTER_WITH_AUDIO));
      respond('video1_stream.m3u8?session=abc', ok(mediaPlaylist(videoFirst, videoCount)));
      respond('audio_stream.m3u8?session=abc', ok(mediaPlaylist(audioFirst, audioCount, 'a', 'ainit.mp4')));
      respond('init.mp4?session=abc', ok(initSegment(1, AVC_SAMPLE_ENTRY).buffer));
      respond('ainit.mp4?session=abc', ok(initSegment(1, AAC_SAMPLE_ENTRY).buffer));

      for (let i = 0; i < 40; i++) {
        respond(`seg${i}.mp4?session=abc`, ok(mediaSegment(1, i, [
          i,
        ]).buffer));
        respond(`aseg${i}.mp4?session=abc`, ok(mediaSegment(1, i, [
          100 + i,
        ]).buffer));
      }
    }

    function trackIds (segment) {
      return readBoxes(segment)
        .filter((box) => box.type === 'moof')
        .map((moof) => {
          const traf = readBoxes(segment, moof.start + 8, moof.end).find((box) => box.type === 'traf');
          const tfhd = readBoxes(segment, traf.start + 8, traf.end).find((box) => box.type === 'tfhd');

          return ((segment[tfhd.start + 12] << 24) | (segment[tfhd.start + 13] << 16) |
            (segment[tfhd.start + 14] << 8) | segment[tfhd.start + 15]) >>> 0;
        });
    }

    function mdatPayloads (segment) {
      return readBoxes(segment)
        .filter((box) => box.type === 'mdat')
        .map((mdat) => Array.from(segment.slice(mdat.start + 8, mdat.end)));
    }

    it('plays the audio with the video, with the codecs of both and one init segment', async () => {
      respondWithAudio(10, 3, 10, 3);

      await client.initialize();

      const { mimeCodec, moov } = await client.play();

      expect(mimeCodec).toBe('video/mp4; codecs="avc1.64001e,mp4a.40.2"');
      expect(readBoxes(moov).map((box) => box.type)).toEqual([
        'ftyp',
        'moov',
      ]);

      const moovBox = readBoxes(moov)[1];

      expect(readBoxes(moov, moovBox.start + 8, moovBox.end).filter((box) => box.type === 'trak')).toHaveLength(2);
      expect(requested).toContain(`${BASE}/audio_stream.m3u8?session=abc`);
      expect(requested).toContain(`${BASE}/ainit.mp4?session=abc`);
    });

    it('emits each video segment followed by the audio segment of the same time, as the second track', async () => {
      respondWithAudio(10, 3, 10, 3);

      await client.initialize();
      await client.play();
      client.onReadyForSegments();

      await waitFor(() => received.length === 1);

      const segment = new Uint8Array(received[0]);

      expect(readBoxes(segment).map((box) => box.type)).toEqual([
        'moof',
        'mdat',
        'moof',
        'mdat',
      ]);
      expect(trackIds(segment)).toEqual([
        1,
        2,
      ]);
      expect(mdatPayloads(segment)).toEqual([
        [
          12,
        ],
        [
          112,
        ],
      ]);
    });

    it('starts with the audio and video segments of the same sequence number', async () => {
      client.START_SEGMENT_COUNT = 2;
      respondWithAudio(10, 3, 10, 3);

      await client.initialize();
      await client.play();
      client.onReadyForSegments();

      await waitFor(() => received.length === 2);

      expect(received.map((segment) => mdatPayloads(new Uint8Array(segment)))).toEqual([
        [
          [
            11,
          ],
          [
            111,
          ],
        ],
        [
          [
            12,
          ],
          [
            112,
          ],
        ],
      ]);
    });

    it('waits for the audio playlist to catch up with the video playlist', async () => {
      // The video has segment 12, but the audio does not have it yet
      respondWithAudio(10, 3, 9, 3);

      await client.initialize();
      await client.play();
      client.onReadyForSegments();

      await waitFor(() => received.length === 1);

      expect(mdatPayloads(new Uint8Array(received[0]))).toEqual([
        [
          11,
        ],
        [
          111,
        ],
      ]);

      await sleep(80);

      // Still waiting for the audio of 12, and its video was not fetched
      expect(received).toHaveLength(1);
      expect(requested).not.toContain(`${BASE}/seg12.mp4?session=abc`);

      // The audio playlist now has it
      respond('audio_stream.m3u8?session=abc', ok(mediaPlaylist(10, 3, 'a', 'ainit.mp4')));

      await waitFor(() => received.length === 2);

      expect(mdatPayloads(new Uint8Array(received[1]))).toEqual([
        [
          12,
        ],
        [
          112,
        ],
      ]);
    });

    it('plays a video segment without audio if the audio playlist has moved past it', async () => {
      respondWithAudio(10, 3, 20, 3);

      await client.initialize();
      await client.play();
      client.onReadyForSegments();

      await waitFor(() => received.length === 1);

      const segment = new Uint8Array(received[0]);

      expect(readBoxes(segment).map((box) => box.type)).toEqual([
        'moof',
        'mdat',
      ]);
      expect(trackIds(segment)).toEqual([
        1,
      ]);
    });

    it('can be told to play only the video', async () => {
      client.ENABLE_AUDIO = false;
      respondWithAudio(10, 3, 10, 3);

      await client.initialize();

      const { mimeCodec, moov } = await client.play();

      // The audio codec is no longer announced, since it will not be there
      expect(mimeCodec).toBe('video/mp4; codecs="avc1.64001e"');
      expect(readBoxes(moov, readBoxes(moov)[1].start + 8, readBoxes(moov)[1].end).filter((box) => box.type === 'trak')).toHaveLength(1);

      client.onReadyForSegments();

      await waitFor(() => received.length === 1);

      expect(trackIds(new Uint8Array(received[0]))).toEqual([
        1,
      ]);
      expect(requested.filter((url) => url.includes('audio') || url.includes('aseg') || url.includes('ainit'))).toEqual([]);
    });

    it('derives both codecs from the init segments when the master has no CODECS', async () => {
      respondWithAudio(10, 3, 10, 3);
      respond('index.m3u8', ok(MASTER_WITH_AUDIO.replace('CODECS="avc1.64001e,mp4a.40.2",', '')));

      await client.initialize();

      const { mimeCodec } = await client.play();

      expect(mimeCodec).toBe('video/mp4; codecs="avc1.4d0029,mp4a.40.2"');
    });

    it('fails to play if the audio playlist cannot be fetched', async () => {
      respondWithAudio(10, 3, 10, 3);
      respond('audio_stream.m3u8?session=abc', {
        ok: false,
        status: 404,
      });

      await client.initialize();

      await expect(client.play()).rejects.toThrow(/404/);
    });
  });

  it('requires an hls stream configuration', () => {
    expect(() => HlsClient.factory(
      'test',
      'client-id',
      StreamConfiguration.fromUrl('clsp://host:9001/stream'),
    )).toThrow(/HLS/);
  });

  it('exposes drift thresholds that fit multi-second segments', async () => {
    client.START_SEGMENT_COUNT = 2;

    await client.initialize();
    await client.play();

    // target duration of 4 seconds
    expect(client.driftThresholdSeconds).toBe(16);
    expect(client.liveEdgeOffsetSeconds).toBe(8);
    expect(client.queueAgeLimitSeconds).toBe(8);
  });
});
