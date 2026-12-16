import HlsClient from '../HlsClient';
import StreamConfiguration from '../../StreamConfiguration';

const BASE = 'http://host:8888/frontyard';

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4528868,CODECS="avc1.4d0029",RESOLUTION=1280x960
video1_stream.m3u8?session=abc
`;

function mediaPlaylist (firstSequence, count) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:10',
    '#EXT-X-TARGETDURATION:4',
    `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`,
    '#EXT-X-MAP:URI="init.mp4?session=abc"',
  ];

  for (let i = 0; i < count; i++) {
    lines.push('#EXTINF:3.7,');
    lines.push(`seg${firstSequence + i}.mp4?session=abc`);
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

  it('uses 2 segments as the default start', () => {
    expect(HlsClient.factory(
      'test',
      'client-id',
      StreamConfiguration.fromUrl(`${BASE}/`),
    ).START_SEGMENT_COUNT).toBe(2);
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
