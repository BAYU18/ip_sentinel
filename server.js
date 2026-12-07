/**
 * server.js - Ultra-lightweight HTTP + SSE Server for IP Segment Monitor
 * Runs on Node.js 22 native modules (zero external npm packages)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');

const db = require('./db.js');
const scanner = require('./scanner.js');

const PORT = parseInt(process.env.PORT || '3005', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

// MIME types dictionary
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// Connected SSE clients
const sseClients = new Set();

const broadcastSSE = (eventName, data) => {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (e) {
      sseClients.delete(client);
    }
  }
};

// Wire scanner events to SSE
scanner.on('host_updated', (data) => broadcastSSE('host_updated', data));
scanner.on('batch_start', (data) => broadcastSSE('batch_start', data));
scanner.on('batch_progress', (data) => broadcastSSE('batch_progress', data));
scanner.on('batch_complete', (data) => {
  broadcastSSE('batch_complete', data);
  broadcastSSE('stats', db.getStats());
});
scanner.on('state_change', (data) => broadcastSSE('scanner_state', data));
scanner.on('config_updated', (data) => broadcastSSE('scanner_config', data));

// Helper: send JSON response
const sendJson = (res, statusCode, data) => {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
};

// Helper: parse request body JSON
const parseJsonBody = (req) => {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) req.destroy(); // 1MB flood protection
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
};

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  // --- API ROUTES ---

  // 1. SSE Stream
  if (pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(': connected\n\n');

    // Send initial snapshot
    res.write(`event: init\ndata: ${JSON.stringify({
      stats: db.getStats(),
      scanner: scanner.getStatus()
    })}\n\n`);

    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // 2. Overview Stats
  if (pathname === '/api/stats' && method === 'GET') {
    const segment = (parsedUrl.query && parsedUrl.query.segment) || null;
    return sendJson(res, 200, {
      ok: true,
      stats: db.getStats(segment),
      scanner: scanner.getStatus()
    });
  }

  // 3. Hosts List (Filtered)
  if (pathname === '/api/hosts' && method === 'GET') {
    const segment = parsedUrl.query.segment || null;
    const status = parsedUrl.query.status || null;
    const search = parsedUrl.query.search || null;
    const limit = parseInt(parsedUrl.query.limit || '5000', 10);
    const offset = parseInt(parsedUrl.query.offset || '0', 10);

    const hosts = db.getHosts({ segment, status, search, limit, offset });
    return sendJson(res, 200, {
      ok: true,
      count: hosts.length,
      hosts
    });
  }

  // 4c. Add or Reserve Host (Voice & Manual Action)
  if (pathname === '/api/hosts/add' && method === 'POST') {
    const body = await parseJsonBody(req);
    const host = db.addOrUpdateHost(body);
    if (!host) {
      return sendJson(res, 400, { ok: false, error: 'Format IP atau data tidak valid' });
    }
    broadcastSSE('host_metadata_updated', host);
    broadcastSSE('stats', db.getStats());
    return sendJson(res, 201, { ok: true, host });
  }

  // 4. Single Host Detail
  if (pathname.startsWith('/api/hosts/') && method === 'GET') {
    const ip = pathname.replace('/api/hosts/', '');
    const host = db.getHost(ip);
    if (!host) {
      return sendJson(res, 404, { ok: false, error: 'Host not found' });
    }
    return sendJson(res, 200, { ok: true, host });
  }

  // 4b. Update Host Metadata (Nama Perangkat / User & Unit Kerja)
  if (pathname.startsWith('/api/hosts/') && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    const ip = pathname.replace('/api/hosts/', '');
    const body = await parseJsonBody(req);
    const updated = db.updateHostMetadata(ip, body);
    if (!updated) {
      return sendJson(res, 404, { ok: false, error: 'Host not found' });
    }
    broadcastSSE('host_metadata_updated', updated);
    broadcastSSE('stats', db.getStats());
    return sendJson(res, 200, { ok: true, host: updated });
  }

  // 5. On-Demand Instant Ping
  if (pathname.startsWith('/api/ping/') && method === 'POST') {
    const ip = pathname.replace('/api/ping/', '');
    const result = await scanner.pingImmediate(ip);
    broadcastSSE('stats', db.getStats());
    return sendJson(res, 200, { ok: true, result });
  }

  // 6. Scanner Controls
  if (pathname === '/api/scanner/start' && method === 'POST') {
    scanner.start();
    return sendJson(res, 200, { ok: true, status: scanner.getStatus() });
  }

  if (pathname === '/api/scanner/pause' && method === 'POST') {
    scanner.pause();
    return sendJson(res, 200, { ok: true, status: scanner.getStatus() });
  }

  if (pathname === '/api/scanner/scan-segment' && method === 'POST') {
    const body = await parseJsonBody(req);
    const segment = body.segment || 'all';
    const result = scanner.scanSegment(segment);
    return sendJson(res, 200, { ok: true, segment, ...result });
  }

  if (pathname === '/api/scanner/settings' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (body.intervalSec) {
      scanner.setIntervalSec(body.intervalSec);
    }
    if (body.concurrency) {
      scanner.setConcurrency(body.concurrency);
    }
    if (body.activeSegment) {
      scanner.activeSegment = body.activeSegment;
      db.setSetting('active_segment', body.activeSegment);
    }
    broadcastSSE('stats', db.getStats());
    return sendJson(res, 200, { ok: true, status: scanner.getStatus() });
  }

  // --- STATIC FILE SERVING ---
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
  const absPath = path.join(PUBLIC_DIR, filePath);

  if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
    const ext = path.extname(absPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600'
    });
    return fs.createReadStream(absPath).pipe(res);
  }

  // 404
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[IP Monitor] Server running on http://0.0.0.0:${PORT}`);
  scanner.init();
});

module.exports = { server, broadcastSSE };
