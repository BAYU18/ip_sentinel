/**
 * test.js - Comprehensive Verification Suite for IP Segment Monitor
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const db = require('./db.js');
const scanner = require('./scanner.js');

test('1. Database Initialization & Seeding', (t) => {
  const stats = db.getStats();
  assert.strictEqual(stats.total, 2032, 'Total hosts should be 2032 (including 192.168.4.0/22)');
  assert.strictEqual(stats.segments.length, 8, 'Should have 8 segments (0.x to 7.x)');
  for (let i = 0; i < 8; i++) {
    assert.strictEqual(stats.segments[i].total, 254, `Segment ${i} must have 254 IPs`);
  }
});

test('2. Host Filtering by Segment & Search', (t) => {
  const seg0 = db.getHosts({ segment: '192.168.0.x' });
  assert.strictEqual(seg0.length, 254, 'Segment 192.168.0.x should return 254 hosts');

  const searchSimrs = db.getHosts({ search: 'SIMRS' });
  assert.ok(searchSimrs.length > 0, 'Search for SIMRS should return records');
  assert.ok(searchSimrs.some(h => h.unit_kerja && h.unit_kerja.includes('SIMRS')));

  const searchIp = db.getHosts({ search: '192.168.1.1' });
  assert.ok(searchIp.length > 0, 'Search for IP substring should return matching records');
  assert.ok(searchIp.some(h => h.ip === '192.168.1.1'), 'Search results should contain exact IP 192.168.1.1');
});

test('3. Scanner Immediate Probe Execution', async (t) => {
  // Probe self 192.168.0.222
  const resSelf = await scanner.pingImmediate('192.168.0.222');
  assert.strictEqual(resSelf.ip, '192.168.0.222');
  assert.strictEqual(resSelf.success, true, 'Self ping must succeed');
  assert.ok(resSelf.latency_ms >= 0, 'Latency must be >= 0');
  assert.strictEqual(resSelf.host.status, 'online');
  assert.strictEqual(resSelf.host.ever_replied, 1);
  assert.ok(resSelf.host.last_seen != null, 'last_seen must be set');

  // Verify DB reflects this
  const host = db.getHost('192.168.0.222');
  assert.strictEqual(host.status, 'online');
  assert.strictEqual(host.ever_replied, 1);
  assert.ok(host.history.length > 0, 'Ping history must be recorded');
});

test('4. Color Semantics: Green (Online), Orange (Offline/Pernah Online), Blue (User Ada), Red (Tidak Diketahui)', (t) => {
  const stats = db.getStats();
  assert.ok(stats.online > 0, 'Should have online hosts (Green)');
  assert.ok(stats.offlineSeen >= 0, 'Should have offline previously seen hosts (Orange)');
  assert.ok(stats.hasUserNever > 0, 'Should have hosts with user never online (Blue)');
  assert.ok(stats.unknownNever > 0, 'Should have hosts with unknown never online (Red)');
  assert.strictEqual(stats.online + stats.offlineSeen + stats.hasUserNever + stats.unknownNever, stats.total, 'Exact 4-way partition sum must equal total 2032');

  // Query Orange hosts (Pernah Online, Saat ini Offline)
  const orangeList = db.getHosts({ status: 'offline' });
  assert.strictEqual(orangeList.length, stats.offlineSeen, 'Orange list length should match stats.offlineSeen');
  for (const h of orangeList.slice(0, 10)) {
    assert.notStrictEqual(h.status, 'online', 'Host should not be online');
    assert.strictEqual(h.ever_replied, 1, 'Host must have ever_replied === 1');
  }

  // Query Blue hosts (User Ada, Belum Pernah Online)
  const blueList = db.getHosts({ status: 'has_user' });
  assert.strictEqual(blueList.length, stats.hasUserNever, 'Blue list length should match stats.hasUserNever');
  for (const h of blueList.slice(0, 10)) {
    assert.notStrictEqual(h.status, 'online', 'Host should not be online');
    assert.strictEqual(h.ever_replied, 0, 'Host must have ever_replied === 0');
    assert.ok(h.nama_user && h.nama_user.trim().length > 0, 'Host must have nama_user');
  }

  // Query Red hosts (Tidak Diketahui, Belum Pernah Online)
  const redList = db.getHosts({ status: 'unknown' });
  assert.strictEqual(redList.length, stats.unknownNever, 'Red list length should match stats.unknownNever');
  for (const h of redList.slice(0, 10)) {
    assert.notStrictEqual(h.status, 'online', 'Host should not be online');
    assert.strictEqual(h.ever_replied, 0, 'Host must have ever_replied === 0');
    assert.ok(!h.nama_user || h.nama_user.trim().length === 0, 'Host must have empty/null nama_user');
  }
});

test('5. HTTP Server Endpoints & Asset Delivery', async (t) => {
  // Spawn server on test port 3999
  process.env.PORT = '3999';
  const { server } = require('./server.js');

  await new Promise(r => setTimeout(r, 200));

  // Test GET /api/stats
  const statsRes = await fetch('http://127.0.0.1:3999/api/stats');
  assert.strictEqual(statsRes.status, 200);
  const statsJson = await statsRes.json();
  assert.strictEqual(statsJson.ok, true);
  assert.strictEqual(statsJson.stats.total, 2032);

  // Test GET /
  const htmlRes = await fetch('http://127.0.0.1:3999/');
  assert.strictEqual(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('IP Segment Sentinel'));

  // Test GET /style.css
  const cssRes = await fetch('http://127.0.0.1:3999/style.css');
  assert.strictEqual(cssRes.status, 200);

  // Test GET /app.js
  const jsRes = await fetch('http://127.0.0.1:3999/app.js');
  assert.strictEqual(jsRes.status, 200);

  // Test 6: Edit Nama Perangkat / User via POST /api/hosts/:ip
  const editRes = await fetch('http://127.0.0.1:3999/api/hosts/192.168.4.1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nama_user: 'Router Core Lt 4', unit_kerja: 'IT Jaringan' })
  });
  assert.strictEqual(editRes.status, 200);
  const editJson = await editRes.json();
  assert.strictEqual(editJson.ok, true);
  assert.strictEqual(editJson.host.nama_user, 'Router Core Lt 4');
  assert.strictEqual(editJson.host.unit_kerja, 'IT Jaringan');

  // Verify in DB directly
  const updatedHost = db.getHost('192.168.4.1');
  assert.strictEqual(updatedHost.nama_user, 'Router Core Lt 4');
  assert.strictEqual(updatedHost.unit_kerja, 'IT Jaringan');

  scanner.pause();
  db.setSetting('scanner_enabled', '1');
  server.close();
});

