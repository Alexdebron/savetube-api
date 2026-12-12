const express = require('express');
const crypto = require('crypto');
const axios = require('axios');

const app = express();

class SaveTube {
  constructor() {
    this.key = Buffer.from('C5D58EF67A7584E4A29F6C35BBC4EB12', 'hex');
    this.formats = new Set(['144', '240', '360', '480', '720', '1080', 'mp3']);
    this.http = axios.create({
      timeout: 45000,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: 'https://ytshortdown.com',
        Referer: 'https://ytshortdown.com/',
        'User-Agent': 'Mozilla/5.0'
      },
      // Parse upstream JSON errors ourselves so we can return their message.
      validateStatus: () => true
    });
  }

  extractId(value) {
    try {
      const input = String(value || '').trim();
      if (!input) return null;

      const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
      const host = url.hostname.replace(/^www\./i, '').toLowerCase();
      const youtubeHosts = new Set([
        'youtube.com',
        'm.youtube.com',
        'music.youtube.com',
        'youtube-nocookie.com'
      ]);

      if (host === 'youtu.be') {
        return url.pathname.split('/').filter(Boolean)[0] || null;
      }
      if (!youtubeHosts.has(host)) return null;

      const queryId = url.searchParams.get('v');
      if (queryId) return queryId;

      const parts = url.pathname.split('/').filter(Boolean);
      const marker = parts.findIndex((part) => ['shorts', 'embed', 'v'].includes(part));
      return marker >= 0 ? parts[marker + 1] || null : null;
    } catch (_) {
      return null;
    }
  }

  async getCdn() {
    const response = await this.http.get('https://media.savetube.vip/api/random-cdn');
    const body = response.data;
    if (response.status < 200 || response.status >= 300 || body?.status === false) {
      throw new Error(body?.message || `CDN discovery failed (${response.status})`);
    }

    const rawCdn = body?.cdn;
    if (typeof rawCdn !== 'string' || !rawCdn.trim()) {
      throw new Error('SaveTube CDN was not returned');
    }

    return rawCdn.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
  }

  normalizeDownloadUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value);
      // SaveTube has used both /file and /media paths over time.
      if (url.pathname.startsWith('/file/')) {
        url.pathname = url.pathname.replace(/^\/file\//, '/media/');
      }
      return url.toString();
    } catch (_) {
      return value;
    }
  }

  decrypt(encoded) {
    if (typeof encoded !== 'string' || !encoded.trim()) {
      throw new Error('SaveTube returned no encrypted video information');
    }

    const encrypted = Buffer.from(encoded.replace(/\s/g, ''), 'base64');
    if (encrypted.length <= 16) {
      throw new Error('SaveTube returned an invalid encrypted response');
    }

    const iv = encrypted.subarray(0, 16);
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, iv);
    const plain = Buffer.concat([
      decipher.update(encrypted.subarray(16)),
      decipher.final()
    ]);
    return JSON.parse(plain.toString('utf8'));
  }

  getUpstreamMessage(body, fallback) {
    return body?.message || body?.error || fallback;
  }

  async download(inputUrl, requestedFormat = 'mp3') {
    const id = this.extractId(inputUrl);
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      return { status: false, message: 'A valid YouTube URL is required.' };
    }

    const format = String(requestedFormat || 'mp3').trim().toLowerCase().replace(/p$/, '');
    if (!this.formats.has(format)) {
      return {
        status: false,
        message: 'Unsupported format.',
        formats: [...this.formats]
      };
    }

    try {
      const cdn = await this.getCdn();
      const originUrl = `https://www.youtube.com/watch?v=${id}`;

      const infoResponse = await this.http.post(`https://${cdn}/v2/info`, { url: originUrl });
      const infoBody = infoResponse.data;
      if (infoResponse.status < 200 || infoResponse.status >= 300 || infoBody?.status === false) {
        throw new Error(this.getUpstreamMessage(infoBody, `SaveTube info request failed (${infoResponse.status})`));
      }

      // Current responses normally use data as the encrypted string. Also accept
      // a plain object because the upstream service has changed this shape before.
      const rawInfo = infoBody?.data;
      const info = rawInfo && typeof rawInfo === 'object'
        ? rawInfo
        : this.decrypt(rawInfo);

      if (!info || typeof info !== 'object' || !info.key) {
        throw new Error('SaveTube did not return a conversion key');
      }

      const downloadResponse = await this.http.post(`https://${cdn}/download`, {
        downloadType: format === 'mp3' ? 'audio' : 'video',
        quality: format === 'mp3' ? '128' : format,
        key: info.key
      });
      const payload = downloadResponse.data;

      if (downloadResponse.status < 200 || downloadResponse.status >= 300 || payload?.status === false) {
        throw new Error(this.getUpstreamMessage(payload, `SaveTube download failed (${downloadResponse.status})`));
      }

      const downloadUrl = this.normalizeDownloadUrl(
        payload?.data?.downloadUrl || payload?.data?.url || payload?.downloadUrl || payload?.url
      );
      if (!downloadUrl) {
        throw new Error('SaveTube did not return a download URL');
      }

      return {
        status: true,
        creator: 'Chamod Nimsara',
        result: {
          title: info.title || `YouTube ${id}`,
          format,
          thumbnail: info.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
          duration: info.duration || null,
          cached: Boolean(info.fromCache),
          download_url: downloadUrl
        }
      };
    } catch (error) {
      return {
        status: false,
        creator: 'Chamod Nimsara',
        message: error.response?.data?.message || error.message || 'Unable to create download link.'
      };
    }
  }
}

app.get('/', (_req, res) => {
  res.json({
    status: true,
    creator: 'Chamod Nimsara',
    message: 'SaveTube API is running.'
  });
});

app.get('/download', async (req, res) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  const format = typeof req.query.format === 'string' ? req.query.format : 'mp3';

  if (!url) {
    return res.status(400).json({
      status: false,
      message: 'URL parameter is required.'
    });
  }

  const result = await new SaveTube().download(url, format);
  return res.status(result.status ? 200 : 502).json(result);
});

module.exports = app;

// Local development: node index.js
if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`API listening on port ${port}`));
}
