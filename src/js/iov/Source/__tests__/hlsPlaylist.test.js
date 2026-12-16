import {
  buildMimeCodec,
  getAacCodecFromInitSegment,
  getAvcCodecFromInitSegment,
  parseAttributes,
  parsePlaylist,
  resolveUri,
  selectAudioRendition,
  selectVariant,
} from '../hlsPlaylist';

// A master playlist as served by mediamtx
const MASTER = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS

#EXT-X-STREAM-INF:BANDWIDTH=4528868,AVERAGE-BANDWIDTH=4511421,CODECS="avc1.4d0029",RESOLUTION=1280x960,FRAME-RATE=30.000
video1_stream.m3u8?session=abc
`;

// A media playlist as served by mediamtx
const MEDIA = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:573
#EXT-X-MAP:URI="d29ea_video1_init.mp4?session=abc"
#EXTINF:3.76600,
d29ea_video1_seg573.mp4?session=abc
#EXTINF:3.76599,
d29ea_video1_seg574.mp4?session=abc
#EXT-X-PROGRAM-DATE-TIME:2026-12-15T22:00:53.097-05:00
#EXT-X-DISCONTINUITY
#EXTINF:3.76600,
d29ea_video1_seg575.mp4?session=abc
`;

describe('hlsPlaylist', () => {
  describe('parseAttributes()', () => {
    it('reads quoted and unquoted values, including commas in quotes', () => {
      expect(parseAttributes('BANDWIDTH=123,CODECS="avc1.4d0029,mp4a.40.2",RESOLUTION=1280x960')).toEqual({
        BANDWIDTH: '123',
        CODECS: 'avc1.4d0029,mp4a.40.2',
        RESOLUTION: '1280x960',
      });
    });
  });

  describe('resolveUri()', () => {
    it('resolves relative uris and keeps the query string', () => {
      expect(resolveUri('video1_stream.m3u8?session=abc', 'http://host:8888/frontyard/index.m3u8'))
        .toBe('http://host:8888/frontyard/video1_stream.m3u8?session=abc');
    });

    it('leaves absolute uris alone', () => {
      expect(resolveUri('https://cdn.example.com/a.mp4', 'http://host/b/index.m3u8'))
        .toBe('https://cdn.example.com/a.mp4');
    });
  });

  describe('parsePlaylist()', () => {
    it('parses a master playlist', () => {
      const playlist = parsePlaylist(MASTER, 'http://host:8888/frontyard/index.m3u8');

      expect(playlist.isMaster).toBe(true);
      expect(playlist.variants).toEqual([
        {
          uri: 'http://host:8888/frontyard/video1_stream.m3u8?session=abc',
          bandwidth: 4528868,
          codecs: 'avc1.4d0029',
          resolution: '1280x960',
          audioGroup: null,
        },
      ]);
    });

    it('parses a media playlist', () => {
      const playlist = parsePlaylist(MEDIA, 'http://host:8888/frontyard/video1_stream.m3u8?session=abc');

      expect(playlist.isMaster).toBe(false);
      expect(playlist.targetDuration).toBe(4);
      expect(playlist.mediaSequence).toBe(573);
      expect(playlist.mapUri).toBe('http://host:8888/frontyard/d29ea_video1_init.mp4?session=abc');
      expect(playlist.isEnded).toBe(false);
      expect(playlist.segments).toEqual([
        {
          sequence: 573,
          uri: 'http://host:8888/frontyard/d29ea_video1_seg573.mp4?session=abc',
          duration: 3.766,
          discontinuity: false,
        },
        {
          sequence: 574,
          uri: 'http://host:8888/frontyard/d29ea_video1_seg574.mp4?session=abc',
          duration: 3.76599,
          discontinuity: false,
        },
        {
          sequence: 575,
          uri: 'http://host:8888/frontyard/d29ea_video1_seg575.mp4?session=abc',
          duration: 3.766,
          discontinuity: true,
        },
      ]);
    });

    it('handles windows line endings and an end list', () => {
      const playlist = parsePlaylist(`${MEDIA}#EXT-X-ENDLIST\n`.replace(/\n/g, '\r\n'), 'http://host/a/b.m3u8');

      expect(playlist.segments).toHaveLength(3);
      expect(playlist.isEnded).toBe(true);
    });

    it('rejects something that is not a playlist', () => {
      expect(() => parsePlaylist('<!doctype html>', 'http://host/')).toThrow(/Not a valid HLS playlist/);
    });
  });

  describe('selectVariant()', () => {
    it('chooses the highest bandwidth', () => {
      expect(selectVariant([
        { uri: 'a', bandwidth: 1 },
        { uri: 'b', bandwidth: 3 },
        { uri: 'c', bandwidth: 2 },
      ]).uri).toBe('b');
    });

    it('throws without variants', () => {
      expect(() => selectVariant([])).toThrow();
    });
  });

  describe('getAvcCodecFromInitSegment()', () => {
    it('derives the codec from the avcC box', () => {
      // ... size | 'avcC' | version | profile 0x4d | compat 0x00 | level 0x29
      const init = new Uint8Array([
        0,
        0,
        0,
        0x20,
        0x66,
        0x74,
        0x79,
        0x70,
        0,
        0,
        0,
        0x10,
        0x61,
        0x76,
        0x63,
        0x43,
        0x01,
        0x4d,
        0x00,
        0x29,
        0xff,
        0xe1,
        0,
        0,
      ]);

      expect(getAvcCodecFromInitSegment(init)).toBe('avc1.4d0029');
    });

    it('returns null without an avcC box', () => {
      expect(getAvcCodecFromInitSegment(new Uint8Array(32))).toBeNull();
    });
  });

  describe('audio renditions', () => {
    // As served by mediamtx
    const MASTER_WITH_AUDIO = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS

#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio2",AUTOSELECT=YES,DEFAULT=YES,URI="audio2_stream.m3u8?session=abc"

#EXT-X-STREAM-INF:BANDWIDTH=242273,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25.000,AUDIO="audio"
video1_stream.m3u8?session=abc
`;

    it('are parsed from a master playlist', () => {
      const playlist = parsePlaylist(MASTER_WITH_AUDIO, 'http://host:8888/cam/index.m3u8');

      expect(playlist.isMaster).toBe(true);
      expect(playlist.variants).toHaveLength(1);
      expect(playlist.variants[0].audioGroup).toBe('audio');
      expect(playlist.variants[0].codecs).toBe('avc1.64001e,mp4a.40.2');
      expect(playlist.mediaRenditions).toEqual([
        {
          type: 'AUDIO',
          groupId: 'audio',
          name: 'audio2',
          uri: 'http://host:8888/cam/audio2_stream.m3u8?session=abc',
          isDefault: true,
          isAutoSelect: true,
          language: null,
        },
      ]);
    });

    it('are selected by the variant\'s audio group, preferring the default', () => {
      const variant = {
        audioGroup: 'aud',
      };
      const renditions = [
        {
          type: 'AUDIO',
          groupId: 'other',
          uri: 'other',
          isDefault: true,
        },
        {
          type: 'AUDIO',
          groupId: 'aud',
          uri: 'first',
          isDefault: false,
          isAutoSelect: false,
        },
        {
          type: 'AUDIO',
          groupId: 'aud',
          uri: 'auto',
          isDefault: false,
          isAutoSelect: true,
        },
        {
          type: 'AUDIO',
          groupId: 'aud',
          uri: 'default',
          isDefault: true,
        },
        {
          type: 'SUBTITLES',
          groupId: 'aud',
          uri: 'subs',
          isDefault: true,
        },
        {
          type: 'AUDIO',
          groupId: 'aud',
          uri: null,
          isDefault: true,
        },
      ];

      expect(selectAudioRendition(renditions, variant).uri).toBe('default');
      expect(selectAudioRendition(renditions.filter((r) => r.uri !== 'default'), variant).uri).toBe('auto');
      expect(selectAudioRendition(renditions.filter((r) => ![
        'default',
        'auto',
      ].includes(r.uri)), variant).uri).toBe('first');
    });

    it('are not selected for a variant without audio', () => {
      expect(selectAudioRendition([
        {
          type: 'AUDIO',
          groupId: 'a',
          uri: 'x',
        },
      ], { audioGroup: null })).toBeNull();
      expect(selectAudioRendition([], { audioGroup: 'a' })).toBeNull();
    });

    it('getAacCodecFromInitSegment() finds an mp4a box', () => {
      expect(getAacCodecFromInitSegment(new Uint8Array([
        0,
        0,
        0,
        8,
        0x6d,
        0x70,
        0x34,
        0x61,
        0,
        0,
      ]))).toBe('mp4a.40.2');
      expect(getAacCodecFromInitSegment(new Uint8Array(32))).toBeNull();
    });
  });

  it('buildMimeCodec()', () => {
    expect(buildMimeCodec('avc1.4d0029')).toBe('video/mp4; codecs="avc1.4d0029"');
  });
});
