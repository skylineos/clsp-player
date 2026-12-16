import StreamConfiguration from '../StreamConfiguration';

describe('StreamConfiguration', () => {
  describe('clsp urls', () => {
    it('are parsed as clsp sources', () => {
      const config = StreamConfiguration.fromUrl('clsp://example.com:9001/testpattern');

      expect(config.sourceType).toBe('clsp');
      expect(config.isHls).toBe(false);
      expect(config.playlistUrl).toBeNull();
      expect(config.streamName).toBe('testpattern');
      expect(config.host).toBe('example.com');
      expect(config.port).toBe(9001);
      expect(config.useSSL).toBe(false);
      expect(config.protocol).toBe('clsp');
      expect(config.url).toBe('clsp://example.com:9001/testpattern');
    });

    it('use clsps for ssl', () => {
      const config = StreamConfiguration.fromUrl('clsps://example.com:443/testpattern');

      expect(config.useSSL).toBe(true);
      expect(config.protocol).toBe('clsps');
    });
  });

  describe('http(s) urls', () => {
    it('with a base path default to index.m3u8', () => {
      const config = StreamConfiguration.fromUrl('http://10.43.212.130:8888/frontyard/');

      expect(config.sourceType).toBe('hls');
      expect(config.isHls).toBe(true);
      expect(config.streamName).toBe('frontyard');
      expect(config.host).toBe('10.43.212.130');
      expect(config.port).toBe(8888);
      expect(config.useSSL).toBe(false);
      expect(config.protocol).toBe('http');
      expect(config.playlistUrl).toBe('http://10.43.212.130:8888/frontyard/index.m3u8');
      expect(config.url).toBe('http://10.43.212.130:8888/frontyard/index.m3u8');
    });

    it('without a trailing slash default to index.m3u8', () => {
      const config = StreamConfiguration.fromUrl('http://localhost:8888/frontyard');

      expect(config.playlistUrl).toBe('http://localhost:8888/frontyard/index.m3u8');
    });

    it('with a playlist are used as is', () => {
      const config = StreamConfiguration.fromUrl('https://example.com/live/cam1/stream.m3u8?token=abc');

      expect(config.useSSL).toBe(true);
      expect(config.protocol).toBe('https');
      expect(config.port).toBe(443);
      expect(config.streamName).toBe('live/cam1/stream.m3u8');
      expect(config.playlistUrl).toBe('https://example.com:443/live/cam1/stream.m3u8?token=abc');
    });

    it('default to port 80 for http', () => {
      const config = StreamConfiguration.fromUrl('http://example.com/cam/');

      expect(config.port).toBe(80);
    });

    it('are case insensitive in the scheme', () => {
      const config = StreamConfiguration.fromUrl('HTTP://localhost:8888/frontyard/');

      expect(config.isHls).toBe(true);
    });

    it('survive a round trip through toObject', () => {
      const config = StreamConfiguration.fromUrl('http://localhost:8888/frontyard/');
      const copy = StreamConfiguration.fromObject(config.toObject());

      expect(copy.isHls).toBe(true);
      expect(copy.playlistUrl).toBe(config.playlistUrl);
      expect(copy.streamName).toBe(config.streamName);
    });
  });

  it('rejects other schemes', () => {
    expect(() => StreamConfiguration.fromUrl('ftp://example.com/stream')).toThrow(/cannot be parsed/);
  });

  it('requires a playlistUrl for hls', () => {
    expect(() => StreamConfiguration.factory('name', 'host', 80, false, {}, { sourceType: 'hls' })).toThrow(/playlistUrl/);
  });

  it('rejects an unknown sourceType', () => {
    expect(() => StreamConfiguration.factory('name', 'host', 80, false, {}, { sourceType: 'nope' })).toThrow(/sourceType/);
  });
});
