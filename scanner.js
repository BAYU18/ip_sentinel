/**
 * scanner.js - Safe, Non-Brute-Force Network Scanner Engine
 * Features:
 * - Controlled concurrency worker pool (default: 5 concurrent pings)
 * - Safe inter-packet dispatch pacing (prevents ARP & switch buffer storms)
 * - Strict timeout (1 second per ping probe)
 * - Priority queue for on-demand instant ping
 * - Real-time EventEmitter for Server-Sent Events (SSE)
 */

const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const db = require('./db.js');

class NetworkScanner extends EventEmitter {
  constructor() {
    super();
    this.concurrency = parseInt(db.getSetting('concurrency') || '5', 10);
    this.paceDelayMs = 25; // 25ms delay between job dispatches to prevent spikes
    this.intervalSec = parseInt(db.getSetting('scan_interval_sec') || '60', 10);
    this.isEnabled = db.getSetting('scanner_enabled') === '1';
    this.activeSegment = db.getSetting('active_segment') || 'all';

    this.activeWorkers = 0;
    this.priorityQueue = [];
    this.batchQueue = [];
    this.inFlightIps = new Set();

    this.timer = null;
    this.isScanning = false;
    this.currentBatch = null; // { segment, total, processed, online, offline }

    this.stats = {
      totalPings: 0,
      lastCycleTime: null
    };
  }

  init() {
    console.log(`[Scanner] Initialized with concurrency=${this.concurrency}, interval=${this.intervalSec}s, enabled=${this.isEnabled}`);
    if (this.isEnabled) {
      this.scheduleNextScan(3000); // initial start in 3 seconds
    }
  }

  setConcurrency(num) {
    const val = Math.max(1, Math.min(20, parseInt(num, 10) || 5));
    this.concurrency = val;
    db.setSetting('concurrency', String(val));
    this.emit('config_updated', { concurrency: this.concurrency });
    this.pump();
    return this.concurrency;
  }

  setIntervalSec(sec) {
    const val = Math.max(10, Math.min(3600, parseInt(sec, 10) || 60));
    this.intervalSec = val;
    db.setSetting('scan_interval_sec', String(val));
    this.emit('config_updated', { intervalSec: this.intervalSec });
    if (this.isEnabled) {
      this.reschedule();
    }
    return this.intervalSec;
  }

  start() {
    this.isEnabled = true;
    db.setSetting('scanner_enabled', '1');
    this.emit('state_change', this.getStatus());
    this.scheduleNextScan(1000);
  }

  pause() {
    this.isEnabled = false;
    db.setSetting('scanner_enabled', '0');
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.emit('state_change', this.getStatus());
  }

  scheduleNextScan(delayMs = null) {
    if (this.timer) clearTimeout(this.timer);
    if (!this.isEnabled) return;

    const delay = delayMs !== null ? delayMs : this.intervalSec * 1000;
    this.timer = setTimeout(() => {
      this.runScheduledCycle();
    }, delay);
  }

  reschedule() {
    this.scheduleNextScan();
  }

  getStatus() {
    return {
      isEnabled: this.isEnabled,
      isScanning: this.isScanning,
      concurrency: this.concurrency,
      intervalSec: this.intervalSec,
      activeSegment: this.activeSegment,
      inFlightCount: this.activeWorkers,
      queueLength: this.priorityQueue.length + this.batchQueue.length,
      currentBatch: this.currentBatch,
      lastCycleTime: this.stats.lastCycleTime
    };
  }

  /**
   * Safe single ping promise
   */
  probe(ip) {
    return new Promise((resolve) => {
      const startTime = Date.now();
      // -c 1: 1 packet
      // -W 1: 1 second timeout
      // -i 0.2: safe interval
      execFile('ping', ['-c', '1', '-W', '1', ip], (err, stdout) => {
        const elapsed = Date.now() - startTime;
        if (err) {
          resolve({ ip, success: false, latency_ms: null });
        } else {
          const match = stdout.match(/time=([\d.]+)\s*ms/);
          const latency = match ? parseFloat(match[1]) : elapsed;
          resolve({ ip, success: true, latency_ms: latency });
        }
      });
    });
  }

  /**
   * Immediate priority on-demand ping for single IP
   */
  pingImmediate(ip) {
    return new Promise((resolve) => {
      this.priorityQueue.unshift({
        ip,
        resolve: (result) => {
          resolve(result);
        }
      });
      this.pump();
    });
  }

  /**
   * Enqueue a segment or all segments for a batch scan
   */
  scanSegment(segment = 'all') {
    const hosts = db.getHosts({ segment: segment === 'all' ? null : segment, limit: 5000 });
    if (!hosts || hosts.length === 0) return { enqueued: 0 };

    this.isScanning = true;
    this.currentBatch = {
      segment,
      total: hosts.length,
      processed: 0,
      online: 0,
      offline: 0,
      startTime: Date.now()
    };

    this.emit('batch_start', this.currentBatch);

    // Filter out already in-flight or already queued to avoid duplication
    const queuedIps = new Set(this.batchQueue.map(item => item.ip));
    let enqueued = 0;

    for (const host of hosts) {
      if (!this.inFlightIps.has(host.ip) && !queuedIps.has(host.ip)) {
        this.batchQueue.push({ ip: host.ip, segment: host.segment });
        enqueued++;
      }
    }

    this.pump();
    return { enqueued, total: hosts.length };
  }

  /**
   * Internal queue pump with concurrency & pacing
   */
  pump() {
    while (this.activeWorkers < this.concurrency && (this.priorityQueue.length > 0 || this.batchQueue.length > 0)) {
      let task = null;
      let isPriority = false;

      if (this.priorityQueue.length > 0) {
        task = this.priorityQueue.shift();
        isPriority = true;
      } else if (this.batchQueue.length > 0) {
        task = this.batchQueue.shift();
      }

      if (!task) break;

      const ip = task.ip;
      if (this.inFlightIps.has(ip)) {
        // Already being pinged, skip or requeue
        continue;
      }

      this.activeWorkers++;
      this.inFlightIps.add(ip);

      // Execute probe with slight pacing
      setTimeout(async () => {
        try {
          const result = await this.probe(ip);
          this.stats.totalPings++;

          // Update DB
          const updatedHost = db.updateHostPingResult(ip, {
            success: result.success,
            latency_ms: result.latency_ms
          });

          // Notify priority resolver if any
          if (task.resolve) {
            task.resolve({ ...result, host: updatedHost });
          }

          // Update current batch tracking
          if (this.currentBatch) {
            this.currentBatch.processed++;
            if (result.success) {
              this.currentBatch.online++;
            } else {
              this.currentBatch.offline++;
            }

            this.emit('batch_progress', {
              ...this.currentBatch,
              percent: Math.round((this.currentBatch.processed / this.currentBatch.total) * 100)
            });

            if (this.currentBatch.processed >= this.currentBatch.total || this.batchQueue.length === 0) {
              this.emit('batch_complete', this.currentBatch);
              this.currentBatch = null;
              this.isScanning = false;
              this.emit('state_change', this.getStatus());
            }
          }

          // Broadcast real-time single host update via SSE
          this.emit('host_updated', {
            ip,
            status: updatedHost.status,
            ever_replied: updatedHost.ever_replied,
            last_seen: updatedHost.last_seen,
            last_checked: updatedHost.last_checked,
            last_latency_ms: updatedHost.last_latency_ms,
            consecutive_fails: updatedHost.consecutive_fails,
            online_since: updatedHost.online_since
          });

        } catch (err) {
          console.error('[Scanner Error]', ip, err);
        } finally {
          this.inFlightIps.delete(ip);
          this.activeWorkers--;
          this.pump();
        }
      }, this.paceDelayMs);
    }
  }

  /**
   * Background scan runner called by interval
   */
  async runScheduledCycle() {
    if (!this.isEnabled) return;

    console.log('[Scanner] Running scheduled scan cycle for segment:', this.activeSegment);
    this.stats.lastCycleTime = new Date().toISOString();

    this.scanSegment(this.activeSegment);

    // Schedule next cycle after this batch or interval
    this.scheduleNextScan();
  }
}

// Singleton scanner instance
const scanner = new NetworkScanner();

module.exports = scanner;
