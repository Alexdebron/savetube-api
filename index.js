const express = require('express');
const crypto = require('crypto');
const initCycleTLS = require('cycletls');

const app = express();

const API = 'https://media.savetube.vip/api/random-cdn';
const KEY = Buffer.from('C5D58EF67A7584E4A29F6C35BBC4EB12', 'hex');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const JA3 =
  '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53-10,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-21,29-23-24-25-256-257,0';
const HEAD = {
  'content-type': 'application/json',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  referer: 'https://save-tube.com/',
  origin: 'https://save-tube.com',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'cross-site'
};

let clientPromise;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toJson(value) {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) return value;
  return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value));
}

async function getClient() {
  if (!clientPromise) clientPromise = initCycleTLS();
  try {
    return await clientPromise;
  } catch (error) {
    clientPromise = initCycleTLS();
    return clientPromise;
  }
}

async function closeClient() {
  if (!clientPromise) return;
  try {
    const client = await clientPromise;
    await client.exit();
  } catch (_) {
    // CycleTLS may already be closed after a failed request.
  }
  clientPromise = null;
}

function decrypt(encoded) {
  const encrypted = Buffer.from(String(encoded).replace(/\s/g, ''), 'base64');
  if (encrypted.length <= 16) throw new Error('Encrypted payload too short');

  const decipher = crypto.createDecipheriv('aes-128-cbc', KEY, encrypted.subarray(0, 16));
  const text = Buffer.concat([
    decipher.update(encrypted.subarray(16)),
    decipher.final()
  ]).toString('utf8');

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('No JSON found in encrypted payload');
  return JSON.parse(text.slice(start, end + 1));
}

async function call(client, url, body = null, timeout = 45000) {
  const options = {
    headers: HEAD,
    userAgent: UA,
    ja3: JA3,
    timeout
  };
  if (body) options.body = JSON.stringify(body);

  const response = await client(url, options, body ? 'post' : 'get');
  return toJson(response.data);
}

function parseVideoId(value) {
  const match = /(?:youtu\.be\/|[?&]v=|shorts\/|embed\/|live\/)([\w-]{11})/.exec(
    String(value || '')
  );
  return match ? match[1] : null;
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

async function fetchInfo(client, inputUrl) {
  let last = 'unknown';

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const cdnResponse = await call(client, API);
      const cdn = cdnResponse?.cdn;
      if (!cdn) throw new Error('SaveTube CDN was not returned');

      // Keep the original URL: this matches the current SaveTube frontend.
      const response = await call(client, `https://${cdn}/v2/info`, { url: inputUrl });
      if (response?.status && response.data) {
        const data = typeof response.data === 'string'
          ? decrypt(response.data)
          : response.data;
        return { cdn, data };
      }
      last = response?.message || 'SaveTube rejected the video URL';
    } catch (error) {
      last = error.message || String(error);
    }
    await sleep(400);
  }

  throw new Error(`SaveTube info: ${last}`);
}

async function fetchLink(client, cdn, key, downloadType, quality) {
  let last = 'unknown';

  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await call(
        client,
        `https://${cdn}/download`,
        {
          downloadType,
          quality: String(quality),
          key
        },
        90000
      );
      const link = normalizeDownloadUrl(response?.data?.downloadUrl || response?.downloadUrl);
      if (link) return link;
      last = response?.message || 'SaveTube did not return a download URL';
    } catch (error) {
      last = error.message || String(error);
    }
    await sleep(800);
  }

  throw new Error(`SaveTube download: ${last}`);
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

    let client;
    try {
      client = await getClient();
      const { cdn, data } = await fetchInfo(client, String(inputUrl).trim());
      if (!data?.key) throw new Error('SaveTube did not return a conversion key');

      const isAudio = format === 'mp3';
      const downloadUrl = await fetchLink(
        client,
        cdn,
        data.key,
        isAudio ? 'audio' : 'video',
        isAudio ? 128 : format
      );

      return {
        status: true,
        creator: 'Chamod Nimsara',
        result: {
          title: data.title || `YouTube ${id}`,
          format,
          thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
          duration: data.duration || data.durationLabel || null,
          cached: Boolean(data.fromCache),
          download_url: downloadUrl
        }
      };
    } catch (error) {
      return {
        status: false,
        creator: 'Chamod Nimsara',
        message: error.message || 'Unable to create download link.'
      };
    } finally {
      // Keep the CycleTLS process reusable between requests, but allow a clean
      // shutdown when the Node process exits.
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
  const server = app.listen(port, () => console.log(`API listening on port ${port}`));
  const shutdown = async () => {
    server.close();
    await closeClient();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
