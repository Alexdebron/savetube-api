const express = require('express');
const crypto = require('crypto');

const app = express();

const BASE = 'https://save-tube.com';
const CDN_API = 'https://media.savetube.vip/api/random-cdn';
const HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  origin: BASE,
  referer: `${BASE}/youtube-video-downloader/`,
  'user-agent':
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  'sec-ch-ua': '"Chromium";v="141", "Not?A_Brand";v="8"',
  'sec-ch-ua-mobile': '?1',
  'sec-ch-ua-platform': '"Android"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'cross-site'
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseVideoId(value) {
  const match = /(?:youtu\.be\/|[?&]v=|shorts\/|embed\/|live\/)([\w-]{11})/.exec(
    String(value || '')
  );
  return match ? match[1] : null;
}

async function fetchJson(url, body = undefined, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: HEADERS,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`${url} returned HTTP ${response.status}`);
    }
    if (!response.ok) throw new Error(json?.message || `${url} returned HTTP ${response.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function decrypt(encoded, key) {
  const encrypted = Buffer.from(String(encoded).replace(/\s/g, ''), 'base64');
  if (encrypted.length <= 16) throw new Error('Encrypted payload too short');

  const decipher = crypto.createDecipheriv('aes-128-cbc', key, encrypted.subarray(0, 16));
  const text = Buffer.concat([
    decipher.update(encrypted.subarray(16)),
    decipher.final()
  ]).toString('utf8');

  // Tolerate non-JSON text around the encrypted payload.
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('No JSON found in encrypted payload');
  return JSON.parse(text.slice(start, end + 1));
}

async function fetchLiveKey() {
  const html = await (await fetch(`${BASE}/youtube-video-downloader/`, { headers: HEADERS })).text();
  const chunkPath =
    html.match(/src="(\/_next\/static\/chunks\/558-[^"]+\.js)"/)?.[1] ||
    html.match(/src="(\/_next\/static\/chunks\/[^\"]*558[^\"]*\.js)"/)?.[1];
  if (!chunkPath) throw new Error('SaveTube frontend key chunk was not found');

  const js = await (await fetch(BASE + chunkPath, { headers: HEADERS })).text();
  const tableSource = js.match(/function p\(\)\{let e=\[([^\]]+)\]/)?.[1] || '';
  const values = [...tableSource.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
  if (values.length < 10) throw new Error('SaveTube frontend string table was not found');

  const checksum = Number(js.match(/if\((\d+)(?:===|==)e\)/)?.[1]);
  const expression =
    js.match(/e=(-parseInt\(a\(\d+\)\)[^;]+?)(?:;if\(\d+===e\))/)?.[1] ||
    '-parseInt(a(469))/1*(parseInt(a(451))/2)+-parseInt(a(466))/3*(parseInt(a(455))/4)+-parseInt(a(465))/5*(parseInt(a(474))/6)+-parseInt(a(450))/7+-parseInt(a(468))/8+parseInt(a(454))/9+-parseInt(a(452))/10*(-parseInt(a(471))/11)';
  if (!checksum) throw new Error('SaveTube frontend key pattern changed');

  let rotated = values.slice();
  for (let index = 0; index < rotated.length; index += 1) {
    const lookup = (number) => rotated[number - 450];
    try {
      // This expression is taken from the public frontend's obfuscation check.
      if (Function('a', `return ${expression}`)(lookup) === checksum) break;
    } catch (_) {
      // Continue rotating until the checksum matches.
    }
    rotated.push(rotated.shift());
  }

  const lookup = (number) => rotated[number - 450];
  const keyHex = `C5D58EF67A${lookup(456)}${lookup(464)}12`;
  if (!/^[0-9A-Fa-f]{32}$/.test(keyHex)) throw new Error('Invalid SaveTube AES key');
  return Buffer.from(keyHex, 'hex');
}

async function randomCdn() {
  const response = await fetchJson(CDN_API);
  if (!response?.cdn) throw new Error('SaveTube CDN was not returned');
  return response.cdn;
}

async function getInfo(inputUrl, key) {
  let lastError = 'SaveTube info request failed';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const cdn = await randomCdn();
      const response = await fetchJson(`https://${cdn}/v2/info`, { url: inputUrl });
      if (response?.status && response.data) {
        const data = typeof response.data === 'string'
          ? decrypt(response.data, key)
          : response.data;
        data._cdn = cdn;
        return data;
      }
      lastError = response?.message || lastError;
    } catch (error) {
      lastError = error.message || String(error);
    }
    await sleep(400 + attempt * 350);
  }
  throw new Error(lastError);
}

function normalizeDownloadUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.pathname.startsWith('/file/')) {
      url.pathname = url.pathname.replace(/^\/file\//, '/media/');
    }
    return url.toString();
  } catch (_) {
    return value;
  }
}

async function resolveFormat(data, quality, type) {
  const list = (type === 'audio' ? data.audio_formats : data.video_formats) || [];
  const selected = quality === 'best'
    ? [...list].sort((a, b) => (+b.quality || 0) - (+a.quality || 0))[0]
    : list.find((item) =>
        String(item.quality) === String(quality) ||
        String(item.label || '').includes(String(quality))
      );

  if (!selected) throw new Error(`quality "${quality}" unavailable`);
  if (selected.url) return { ...selected, downloadUrl: normalizeDownloadUrl(selected.url) };

  const cdn = data._cdn || (await randomCdn());
  const response = await fetchJson(`https://${cdn}/download`, {
    downloadType: type === 'audio' ? 'audio' : 'video',
    quality: String(selected.quality ?? quality),
    key: data.key
  }, 90000);
  const link = normalizeDownloadUrl(response?.data?.downloadUrl || response?.downloadUrl);
  if (!link) throw new Error(response?.message || 'SaveTube did not return a download URL');
  return { ...selected, downloadUrl: link };
}

class SaveTube {
  constructor() {
    this.formats = new Set(['144', '240', '360', '480', '720', '1080', 'mp3']);
  }

  async download(inputUrl, requestedFormat = 'mp3') {
    const id = parseVideoId(inputUrl);
    if (!id) return { status: false, message: 'A valid YouTube URL is required.' };

    const format = String(requestedFormat || 'mp3').trim().toLowerCase().replace(/p$/, '');
    if (!this.formats.has(format)) {
      return { status: false, message: 'Unsupported format.', formats: [...this.formats] };
    }

    try {
      const key = await fetchLiveKey();
      const data = await getInfo(String(inputUrl).trim(), key);
      const type = format === 'mp3' ? 'audio' : 'video';
      const selected = await resolveFormat(data, type === 'audio' ? '128' : format, type);

      return {
        status: true,
        creator: 'Chamod Nimsara',
        result: {
          title: data.title || `YouTube ${id}`,
          format,
          thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
          duration: data.duration || data.durationLabel || null,
          cached: Boolean(data.fromCache),
          download_url: selected.downloadUrl
        }
      };
    } catch (error) {
      return {
        status: false,
        creator: 'Chamod Nimsara',
        message: error.message || 'Unable to create download link.'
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
    return res.status(400).json({ status: false, message: 'URL parameter is required.' });
  }

  const result = await new SaveTube().download(url, format);
  return res.status(result.status ? 200 : 502).json(result);
});

module.exports = app;

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`API listening on port ${port}`));
    }
