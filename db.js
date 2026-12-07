/**
 * db.js - SQLite Storage Layer for IP Segment Monitor
 * Uses Node.js 22 native node:sqlite (zero external dependencies)
 */

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DB_PATH = path.join(__dirname, 'data', 'ip_monitor.db');
const JSONL_PATH = '/home/serverbot/uploads/ip.jsonl';

// Ensure data directory exists
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);

// Enable WAL mode for high performance concurrency
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS hosts (
    ip TEXT PRIMARY KEY,
    segment TEXT NOT NULL,
    host_num INTEGER NOT NULL,
    no_pc INTEGER,
    nama_user TEXT,
    unit_kerja TEXT,
    status TEXT DEFAULT 'untested', -- 'online', 'offline', 'untested'
    ever_replied INTEGER DEFAULT 0, -- 1 if replied at least once, 0 otherwise
    last_seen TEXT DEFAULT NULL,
    last_checked TEXT DEFAULT NULL,
    last_latency_ms REAL DEFAULT NULL,
    consecutive_fails INTEGER DEFAULT 0,
    total_pings INTEGER DEFAULT 0,
    successful_pings INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_hosts_segment ON hosts (segment);
  CREATE INDEX IF NOT EXISTS idx_hosts_status ON hosts (status);
  CREATE INDEX IF NOT EXISTS idx_hosts_ever_replied ON hosts (ever_replied);
  CREATE INDEX IF NOT EXISTS idx_hosts_last_seen ON hosts (last_seen);

  CREATE TABLE IF NOT EXISTS ping_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms REAL
  );

  CREATE INDEX IF NOT EXISTS idx_ping_history_ip ON ping_history (ip, id DESC);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Safe migration: add online_since column if missing & backfill currently online hosts
const hostCols = db.prepare('PRAGMA table_info(hosts)').all().map(c => c.name);
if (!hostCols.includes('online_since')) {
  db.exec('ALTER TABLE hosts ADD COLUMN online_since TEXT DEFAULT NULL;');
}
const onlineToBackfill = db.prepare("SELECT ip, last_seen FROM hosts WHERE status = 'online' AND online_since IS NULL").all();
if (onlineToBackfill.length > 0) {
  const getLastDownId = db.prepare("SELECT MAX(id) as max_id FROM ping_history WHERE ip = ? AND status != 'online'");
  const getFirstUpAfter = db.prepare("SELECT timestamp FROM ping_history WHERE ip = ? AND status = 'online' AND id > ? ORDER BY id ASC LIMIT 1");
  const setOnlineSince = db.prepare('UPDATE hosts SET online_since = ? WHERE ip = ?');
  db.exec('BEGIN');
  try {
    for (const h of onlineToBackfill) {
      const downRow = getLastDownId.get(h.ip);
      const upRow = getFirstUpAfter.get(h.ip, downRow?.max_id || 0);
      const since = upRow?.timestamp || h.last_seen;
      if (since) setOnlineSince.run(since, h.ip);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Set default settings if not exists
const initSetting = (key, defaultValue) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, defaultValue);
  }
};

initSetting('scanner_enabled', '1');
initSetting('scan_interval_sec', '60');
initSetting('concurrency', '5');
initSetting('active_segment', 'all');

// Seed from ip.jsonl if empty
const countRow = db.prepare('SELECT COUNT(*) as count FROM hosts').get();
if (countRow.count === 0 && fs.existsSync(JSONL_PATH)) {
  console.log('[DB] Seeding hosts from', JSONL_PATH);
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO hosts (
      ip, segment, host_num, no_pc, nama_user, unit_kerja, status, ever_replied
    ) VALUES (?, ?, ?, ?, ?, ?, 'untested', 0)
  `);

  const lines = fs.readFileSync(JSONL_PATH, 'utf-8').split('\n');
  let inserted = 0;

  db.exec('BEGIN TRANSACTION;');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed);
      const ip = item.ip_lokal;
      if (!ip) continue;
      const parts = ip.split('.');
      const segment = `${parts[0]}.${parts[1]}.${parts[2]}.x`;
      const hostNum = parseInt(parts[3], 10) || 0;

      insertStmt.run(
        ip,
        segment,
        hostNum,
        item.no_pc || null,
        item.nama_user || null,
        item.unit_kerja || null
      );
      inserted++;
    } catch (err) {
      console.warn('[DB Seed Warn]', err.message);
    }
  }
  db.exec('COMMIT;');
  console.log(`[DB] Successfully seeded ${inserted} hosts.`);
}

// Ensure subnet range is populated (e.g. 192.168.4.0/22 covers 192.168.4.x to 192.168.7.x)
const ensureSubnetRange = (baseIp, cidr) => {
  if (baseIp === '192.168.4.0' && cidr === 22) {
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO hosts (
        ip, segment, host_num, no_pc, nama_user, unit_kerja, status, ever_replied
      ) VALUES (?, ?, ?, NULL, NULL, NULL, 'untested', 0)
    `);

    db.exec('BEGIN TRANSACTION;');
    let added = 0;
    for (let third = 4; third <= 7; third++) {
      const segment = `192.168.${third}.x`;
      for (let fourth = 1; fourth <= 254; fourth++) {
        const ip = `192.168.${third}.${fourth}`;
        const info = insertStmt.run(ip, segment, fourth);
        if (info.changes > 0) added++;
      }
    }
    db.exec('COMMIT;');
    if (added > 0) {
      console.log(`[DB] Added ${added} new hosts for subnet ${baseIp}/${cidr}`);
    }
  }
};

ensureSubnetRange('192.168.4.0', 22);

// Helper methods
const getStats = (segment = null) => {
  const isSeg = segment && segment !== 'all';
  const segWhere = isSeg ? 'WHERE segment = ?' : '';
  const segAnd = isSeg ? 'AND segment = ?' : '';
  const params = isSeg ? [segment] : [];

  const total = db.prepare(`SELECT COUNT(*) as c FROM hosts ${segWhere}`).get(...params).c;
  const online = db.prepare(`SELECT COUNT(*) as c FROM hosts WHERE status = 'online' ${segAnd}`).get(...params).c;
  // 🟠 Orange: Offline / Terputus (Pernah online sebelumnya / ever_replied = 1)
  const offlineSeen = db.prepare(`SELECT COUNT(*) as c FROM hosts WHERE status != 'online' AND ever_replied = 1 ${segAnd}`).get(...params).c;
  // 🔵 Biru: Belum pernah online (ever_replied = 0), namun nama perangkat / user ada
  const hasUserNever = db.prepare(`SELECT COUNT(*) as c FROM hosts WHERE status != 'online' AND ever_replied = 0 AND nama_user IS NOT NULL AND TRIM(nama_user) != '' ${segAnd}`).get(...params).c;
  // 🔴 Merah: Belum pernah online (ever_replied = 0) dan nama perangkat / user tidak diketahui
  const unknownNever = db.prepare(`SELECT COUNT(*) as c FROM hosts WHERE status != 'online' AND ever_replied = 0 AND (nama_user IS NULL OR TRIM(nama_user) = '') ${segAnd}`).get(...params).c;
  
  const avgLatencyRow = db.prepare(`SELECT AVG(last_latency_ms) as avg_lat FROM hosts WHERE status = 'online' AND last_latency_ms IS NOT NULL ${segAnd}`).get(...params);
  const avgLatency = avgLatencyRow && avgLatencyRow.avg_lat ? Number(avgLatencyRow.avg_lat.toFixed(2)) : 0;

  // Segment breakdown
  const segments = db.prepare(`
    SELECT 
      segment,
      COUNT(*) as total,
      SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END) as online,
      SUM(CASE WHEN status != 'online' AND ever_replied = 1 THEN 1 ELSE 0 END) as offline_seen,
      SUM(CASE WHEN status != 'online' AND ever_replied = 0 AND nama_user IS NOT NULL AND TRIM(nama_user) != '' THEN 1 ELSE 0 END) as has_user,
      SUM(CASE WHEN status != 'online' AND ever_replied = 0 AND (nama_user IS NULL OR TRIM(nama_user) = '') THEN 1 ELSE 0 END) as unknown
    FROM hosts
    GROUP BY segment
    ORDER BY segment ASC
  `).all();

  const settingsRows = db.prepare('SELECT key, value FROM settings').all();
  const settings = {};
  for (const s of settingsRows) {
    settings[s.key] = s.value;
  }

  return {
    total,
    online,         // 🟢 Hijau
    offlineSeen,    // 🟠 Orange (Pernah online, sekarang terputus)
    hasUserNever,   // 🔵 Biru (Nama user ada, belum pernah reply)
    unknownNever,   // 🔴 Merah (Nama tidak diketahui, belum pernah reply)
    hasUserOffline: hasUserNever,
    unknownOffline: unknownNever,
    neverOnline: hasUserNever + unknownNever,
    avgLatency,
    segments,
    settings
  };
};

const getHosts = ({ segment, status, search, limit = 5000, offset = 0 } = {}) => {
  let where = [];
  let params = [];

  if (segment && segment !== 'all') {
    where.push('segment = ?');
    params.push(segment);
  }

  if (status) {
    if (status === 'online') {
      where.push("status = 'online'");
    } else if (status === 'offline' || status === 'offline_seen' || status === 'orange') {
      where.push("status != 'online' AND ever_replied = 1");
    } else if (status === 'has_user' || status === 'blue' || status === 'never_online') {
      where.push("status != 'online' AND ever_replied = 0 AND nama_user IS NOT NULL AND TRIM(nama_user) != ''");
    } else if (status === 'unknown' || status === 'red' || status === 'never_replied') {
      where.push("status != 'online' AND ever_replied = 0 AND (nama_user IS NULL OR TRIM(nama_user) = '')");
    }
  }

  if (search) {
    const s = `%${search.trim()}%`;
    where.push('(ip LIKE ? OR nama_user LIKE ? OR unit_kerja LIKE ? OR CAST(no_pc AS TEXT) LIKE ?)');
    params.push(s, s, s, s);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const query = `
    SELECT 
      ip, segment, host_num, no_pc, nama_user, unit_kerja,
      status, ever_replied, last_seen, last_checked, last_latency_ms,
      consecutive_fails, total_pings, successful_pings, online_since
    FROM hosts
    ${whereClause}
    ORDER BY segment ASC, host_num ASC
    LIMIT ? OFFSET ?
  `;
  params.push(limit, offset);

  return db.prepare(query).all(...params);
};

const getHost = (ip) => {
  const host = db.prepare('SELECT * FROM hosts WHERE ip = ?').get(ip);
  if (!host) return null;

  const history = db.prepare(`
    SELECT timestamp, status, latency_ms 
    FROM ping_history 
    WHERE ip = ? 
    ORDER BY id DESC 
    LIMIT 20
  `).all(ip);

  return { ...host, history };
};

const updateHostPingResult = (ip, { success, latency_ms }) => {
  const now = new Date().toISOString();

  if (success) {
    db.prepare(`
      UPDATE hosts SET
        status = 'online',
        ever_replied = 1,
        online_since = CASE WHEN status = 'online' AND online_since IS NOT NULL THEN online_since ELSE ? END,
        last_seen = ?,
        last_checked = ?,
        last_latency_ms = ?,
        consecutive_fails = 0,
        total_pings = total_pings + 1,
        successful_pings = successful_pings + 1
      WHERE ip = ?
    `).run(now, now, now, latency_ms, ip);

    db.prepare(`
      INSERT INTO ping_history (ip, timestamp, status, latency_ms)
      VALUES (?, ?, 'online', ?)
    `).run(ip, now, latency_ms);
  } else {
    db.prepare(`
      UPDATE hosts SET
        status = 'offline',
        online_since = NULL,
        last_checked = ?,
        last_latency_ms = NULL,
        consecutive_fails = consecutive_fails + 1,
        total_pings = total_pings + 1
      WHERE ip = ?
    `).run(now, ip);

    db.prepare(`
      INSERT INTO ping_history (ip, timestamp, status, latency_ms)
      VALUES (?, ?, 'offline', NULL)
    `).run(ip, now);
  }

  // Cleanup old ping history (keep last 5000 records total to stay lean)
  db.prepare(`
    DELETE FROM ping_history 
    WHERE id < (SELECT MAX(id) - 5000 FROM ping_history)
  `).run();

  return db.prepare('SELECT * FROM hosts WHERE ip = ?').get(ip);
};

const updateHostMetadata = (ip, { nama_user, unit_kerja, no_pc }) => {
  const current = db.prepare('SELECT * FROM hosts WHERE ip = ?').get(ip);
  if (!current) return null;

  const newUser = nama_user !== undefined ? (nama_user ? String(nama_user).trim() : null) : current.nama_user;
  const newUnit = unit_kerja !== undefined ? (unit_kerja ? String(unit_kerja).trim() : null) : current.unit_kerja;
  const newNoPc = no_pc !== undefined ? (no_pc ? parseInt(no_pc, 10) : null) : current.no_pc;

  db.prepare(`
    UPDATE hosts SET
      nama_user = ?,
      unit_kerja = ?,
      no_pc = ?
    WHERE ip = ?
  `).run(newUser, newUnit, newNoPc, ip);

  return db.prepare('SELECT * FROM hosts WHERE ip = ?').get(ip);
};

const addOrUpdateHost = ({ ip, nama_user, unit_kerja, no_pc }) => {
  if (!ip) return null;
  const cleanIp = String(ip).trim();
  const parts = cleanIp.split('.');
  if (parts.length !== 4) return null;
  const segment = `${parts[0]}.${parts[1]}.${parts[2]}.x`;
  const host_num = parseInt(parts[3], 10);
  if (isNaN(host_num) || host_num < 1 || host_num > 254) return null;

  const cleanUser = nama_user !== undefined ? (nama_user ? String(nama_user).trim() : null) : null;
  const cleanUnit = unit_kerja !== undefined ? (unit_kerja ? String(unit_kerja).trim() : null) : null;
  const cleanNoPc = no_pc !== undefined ? (no_pc ? parseInt(no_pc, 10) : null) : null;

  const current = db.prepare('SELECT * FROM hosts WHERE ip = ?').get(cleanIp);
  if (current) {
    db.prepare(`
      UPDATE hosts SET
        nama_user = COALESCE(?, nama_user),
        unit_kerja = COALESCE(?, unit_kerja),
        no_pc = COALESCE(?, no_pc)
      WHERE ip = ?
    `).run(cleanUser, cleanUnit, cleanNoPc, cleanIp);
  } else {
    db.prepare(`
      INSERT INTO hosts (ip, segment, host_num, no_pc, nama_user, unit_kerja, status, ever_replied)
      VALUES (?, ?, ?, ?, ?, ?, 'untested', 0)
    `).run(cleanIp, segment, host_num, cleanNoPc, cleanUser, cleanUnit);
  }

  return db.prepare('SELECT * FROM hosts WHERE ip = ?').get(cleanIp);
};

const getSetting = (key) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
};

const setSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
};

module.exports = {
  db,
  getStats,
  getHosts,
  getHost,
  updateHostPingResult,
  updateHostMetadata,
  addOrUpdateHost,
  getSetting,
  setSetting
};
