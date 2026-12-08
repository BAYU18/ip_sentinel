/**
 * app.js - Client-Side Interactive Controller for IP Segment Sentinel
 * Real-time SSE updates, Matrix Heatmap rendering, Fast Search & Diagnostics
 */

(function () {
  'use strict';

  // State
  let hostsMap = new Map(); // ip -> host object
  let currentSegment = 'all';
  let currentStatus = 'all';
  let searchQuery = '';
  let activeView = 'matrix'; // 'matrix' | 'table'
  let uptimeSort = null; // null | 'desc' (terlama) | 'asc' (tersebentar)
  let activeModalIp = null;
  let scannerState = {
    isEnabled: true,
    isScanning: false,
    intervalSec: 60,
    concurrency: 5
  };

  // DOM Elements
  const elStatTotal = document.getElementById('stat-total');
  const elStatOnline = document.getElementById('stat-online');
  const elStatOffline = document.getElementById('stat-offline');
  const elStatNever = document.getElementById('stat-never');
  const elStatDown = document.getElementById('stat-down');
  const elStatAvgLat = document.getElementById('stat-avg-lat');

  const elLiveIndicator = document.getElementById('live-indicator');
  const elLiveText = document.getElementById('live-text');

  const elIntervalSelect = document.getElementById('interval-select');
  const elConcurrencySelect = document.getElementById('concurrency-select');
  const elBtnToggleScanner = document.getElementById('btn-toggle-scanner');
  const elScannerBtnIcon = document.getElementById('scanner-btn-icon');
  const elScannerBtnText = document.getElementById('scanner-btn-text');
  const elBtnScanNow = document.getElementById('btn-scan-now');

  const elProgressBar = document.getElementById('scan-progress-bar');
  const elProgressStatusText = document.getElementById('progress-status-text');
  const elProgressPercentText = document.getElementById('progress-percent-text');
  const elProgressFill = document.getElementById('progress-fill');

  const elSegmentTabs = document.getElementById('segment-tabs');
  const elSearchInput = document.getElementById('search-input');
  const elSearchClear = document.getElementById('search-clear');
  const elStatusFilters = document.getElementById('status-filters');

  const elBtnViewMatrix = document.getElementById('btn-view-matrix');
  const elBtnViewTable = document.getElementById('btn-view-table');
  const elViewMatrixContainer = document.getElementById('view-matrix-container');
  const elViewTableContainer = document.getElementById('view-table-container');

  const elMatrixWrapper = document.getElementById('matrix-wrapper');
  const elTableBody = document.getElementById('table-body');
  const elTableEmpty = document.getElementById('table-empty');
  const elTableCountInfo = document.getElementById('table-count-info');
  const elThSortUptime = document.getElementById('th-sort-uptime');
  const elUptimeSortIcon = document.getElementById('uptime-sort-icon');

  // Modal Elements
  const elHostModal = document.getElementById('host-modal');
  const elModalCloseBtn = document.getElementById('modal-close-btn');
  const elModalBadge = document.getElementById('modal-badge');
  const elModalIp = document.getElementById('modal-ip');
  const elModalUser = document.getElementById('modal-user');
  const elModalUnit = document.getElementById('modal-unit');
  const elModalNoPc = document.getElementById('modal-nopc');
  const elModalSegment = document.getElementById('modal-segment');
  const elModalReplyStatus = document.getElementById('modal-reply-status');
  const elModalLatency = document.getElementById('modal-latency');
  const elModalUptime = document.getElementById('modal-uptime');
  const elModalLastSeen = document.getElementById('modal-lastseen');
  const elModalLastChecked = document.getElementById('modal-lastchecked');
  const elModalTotalPings = document.getElementById('modal-totalpings');
  const elModalSuccessRate = document.getElementById('modal-success-rate');
  const elModalPingBtn = document.getElementById('modal-ping-btn');
  const elModalPingIcon = document.getElementById('modal-ping-icon');
  const elModalPingFeedback = document.getElementById('modal-ping-feedback');
  const elModalHistoryList = document.getElementById('modal-history-list');

  // Edit Meta Elements
  const elModalInputUser = document.getElementById('modal-input-user');
  const elModalInputUnit = document.getElementById('modal-input-unit');
  const elModalBtnSaveMeta = document.getElementById('modal-btn-save-meta');
  const elModalSaveIcon = document.getElementById('modal-save-icon');
  const elModalSaveFeedback = document.getElementById('modal-save-feedback');

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function hasUserName(host) {
    return Boolean(host.nama_user && host.nama_user.trim().length > 0);
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return '-';
    const date = new Date(isoString);
    const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diffSec < 5) return 'Baru saja';
    if (diffSec < 60) return `${diffSec} dtk lalu`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} mnt lalu`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} jam lalu`;
    return date.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function formatFullDateTime(isoString) {
    if (!isoString) return 'Belum pernah';
    const d = new Date(isoString);
    return d.toLocaleString('id-ID', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }) + ` (${formatRelativeTime(isoString)})`;
  }

  function formatUptimeDuration(host) {
    if (!host || host.status !== 'online' || !host.online_since) return null;
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(host.online_since).getTime()) / 1000));
    if (diffSec < 60) return `${diffSec} dtk`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins} mnt`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return remMins > 0 ? `${hours} jam ${remMins} mnt` : `${hours} jam`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `${days} hr ${remHours} jam` : `${days} hr`;
  }

  // --- Color Classification Logic (Sesuai Arahan Capt) ---
  // 1. Hijau: Ping berhasil / Online
  // 2. Orange: Offline / Terputus (Pernah online sebelumnya / ever_replied = 1)
  // 3. Biru: Belum pernah reply (ever_replied = 0), namun nama perangkat / user ada
  // 4. Merah: Belum pernah reply (ever_replied = 0) dan nama tidak diketahui
  function getStatusClass(host) {
    if (host.status === 'online') return 'online'; // 🟢 Hijau
    if (host.ever_replied === 1) return 'offline'; // 🟠 Orange (Pernah online, sekarang terputus)
    if (hasUserName(host)) return 'has-user'; // 🔵 Biru (Nama user terdaftar, belum pernah reply)
    return 'unknown-user'; // 🔴 Merah (Nama tidak diketahui, belum pernah reply)
  }

  function getStatusBadge(host) {
    const cls = getStatusClass(host);
    if (cls === 'online') {
      const lat = host.last_latency_ms != null ? `${host.last_latency_ms.toFixed(1)}ms` : '';
      return `<span class="badge badge-green">🟢 Online ${lat}</span>`;
    }
    if (cls === 'offline') {
      return `<span class="badge badge-orange">🟠 Offline (Down)</span>`;
    }
    if (cls === 'has-user') {
      const safeName = escapeHtml(host.nama_user);
      return `<span class="badge badge-blue" title="${safeName}">🔵 ${safeName}</span>`;
    }
    return `<span class="badge badge-red">🔴 Tidak Diketahui</span>`;
  }

  // --- API Fetchers ---
  async function loadInitialData() {
    try {
      const res = await fetch('/api/hosts');
      const data = await res.json();
      if (data.ok && Array.isArray(data.hosts)) {
        hostsMap.clear();
        for (const h of data.hosts) {
          hostsMap.set(h.ip, h);
        }
        renderView();
        refreshStats();
      }

      const statsRes = await fetch('/api/stats');
      const statsData = await statsRes.json();
      if (statsData.ok) {
        updateStatsUI(statsData.stats);
        updateScannerUI(statsData.scanner);
      }
    } catch (err) {
      console.error('[Load Error]', err);
    }
  }

  // --- Dynamic Stats Recalculation ---
  let statsUpdateTimer = null;
  function scheduleStatsUpdate() {
    if (statsUpdateTimer) return;
    statsUpdateTimer = requestAnimationFrame(() => {
      statsUpdateTimer = null;
      refreshStats();
    });
  }

  function refreshStats() {
    if (!hostsMap || hostsMap.size === 0) return;

    // Single pass over hostsMap.values() to aggregate per segment and globally
    const segAgg = new Map();
    let totalAll = 0;
    let onlineAll = 0;
    let offlineSeenAll = 0;
    let hasUserNeverAll = 0;
    let unknownNeverAll = 0;
    let latSumAll = 0;
    let latCountAll = 0;

    for (const host of hostsMap.values()) {
      const seg = host.segment;
      if (!segAgg.has(seg)) {
        segAgg.set(seg, {
          total: 0,
          online: 0,
          offlineSeen: 0,
          hasUserNever: 0,
          unknownNever: 0,
          latSum: 0,
          latCount: 0
        });
      }
      const s = segAgg.get(seg);

      totalAll++;
      s.total++;

      const isOnline = host.status === 'online';
      const hasEver = host.ever_replied === 1;
      const hasUser = hasUserName(host);

      if (isOnline) {
        onlineAll++;
        s.online++;
        if (host.last_latency_ms != null && host.last_latency_ms > 0) {
          latSumAll += host.last_latency_ms;
          latCountAll++;
          s.latSum += host.last_latency_ms;
          s.latCount++;
        }
      } else if (hasEver) {
        offlineSeenAll++;
        s.offlineSeen++;
      } else if (hasUser) {
        hasUserNeverAll++;
        s.hasUserNever++;
      } else {
        unknownNeverAll++;
        s.unknownNever++;
      }
    }

    // Determine values for currently selected segment
    const isFiltered = currentSegment !== 'all' && segAgg.has(currentSegment);
    const active = isFiltered ? segAgg.get(currentSegment) : {
      total: totalAll,
      online: onlineAll,
      offlineSeen: offlineSeenAll,
      hasUserNever: hasUserNeverAll,
      unknownNever: unknownNeverAll,
      latSum: latSumAll,
      latCount: latCountAll
    };

    // Update Header Metric Cards
    if (elStatTotal) elStatTotal.textContent = active.total.toLocaleString('id-ID');
    const elStatTotalLabel = document.getElementById('stat-total-label');
    const elStatTotalSub = document.getElementById('stat-total-sub');
    if (elStatTotalLabel) {
      elStatTotalLabel.textContent = isFiltered ? `Total IP (${currentSegment})` : 'Total IP Terdaftar';
    }
    if (elStatTotalSub) {
      elStatTotalSub.textContent = isFiltered ? `Segment ${currentSegment} (/24)` : '8 Segment Subnet (/24)';
    }

    if (elStatOnline) elStatOnline.textContent = active.online.toLocaleString('id-ID');
    if (elStatOffline) elStatOffline.textContent = active.offlineSeen.toLocaleString('id-ID');
    if (elStatNever) elStatNever.textContent = active.hasUserNever.toLocaleString('id-ID');
    if (elStatDown) elStatDown.textContent = active.unknownNever.toLocaleString('id-ID');

    const avgLat = active.latCount > 0 ? (active.latSum / active.latCount) : 0;
    if (elStatAvgLat) elStatAvgLat.textContent = avgLat.toFixed(2);

    // Update Segment Tab Badges
    segAgg.forEach((s, seg) => {
      const btn = document.querySelector(`.tab-btn[data-segment="${seg}"]`);
      if (btn) {
        const b = btn.querySelector('.tab-badge');
        if (b) {
          b.textContent = `${s.online} / ${s.total}`;
          b.title = `${s.online} Online, ${s.offlineSeen} Offline (Orange), ${s.hasUserNever} User Ada (Biru), ${s.unknownNever} Tidak Diketahui (Merah)`;
        }
      }

      // Update segment block chips if matrix rendered
      const block = document.getElementById(`matrix-block-${seg.replace(/\./g, '-')}`);
      if (block) {
        const chipOnline = block.querySelector('.chip-online');
        const chipOffline = block.querySelector('.chip-offline');
        const chipNever = block.querySelector('.chip-never');
        const chipDown = block.querySelector('.chip-down');
        if (chipOnline) chipOnline.textContent = `🟢 ${s.online} Online`;
        if (chipOffline) chipOffline.textContent = `🟠 ${s.offlineSeen} Offline`;
        if (chipNever) chipNever.textContent = `🔵 ${s.hasUserNever} User Ada`;
        if (chipDown) chipDown.textContent = `🔴 ${s.unknownNever} Tidak Diketahui`;
      }
    });

    const bAll = document.getElementById('tab-badge-all');
    if (bAll) bAll.textContent = `${onlineAll} / ${totalAll}`;
  }

  function updateStatsUI(stats) {
    if (!stats) return;
    if (hostsMap && hostsMap.size > 0) {
      refreshStats();
      return;
    }

    elStatTotal.textContent = stats.total.toLocaleString('id-ID');
    elStatOnline.textContent = stats.online.toLocaleString('id-ID');
    
    // Card Orange: Offline / Terputus (Pernah Online)
    if (elStatOffline) {
      elStatOffline.textContent = (stats.offlineSeen || 0).toLocaleString('id-ID');
    }

    // Card Biru: Nama User Ada (Belum Online)
    const blueCount = stats.hasUserNever != null ? stats.hasUserNever : (stats.hasUserOffline || 0);
    elStatNever.textContent = blueCount.toLocaleString('id-ID');

    // Card Merah: Tidak Diketahui (Belum Online)
    const redCount = stats.unknownNever != null ? stats.unknownNever : (stats.unknownOffline || 0);
    elStatDown.textContent = redCount.toLocaleString('id-ID');

    elStatAvgLat.textContent = (stats.avgLatency || 0).toFixed(2);

    // Update segment tabs badges
    if (Array.isArray(stats.segments)) {
      stats.segments.forEach((seg) => {
        const btn = document.querySelector(`.tab-btn[data-segment="${seg.segment}"]`);
        if (btn) {
          const b = btn.querySelector('.tab-badge');
          if (b) {
            b.textContent = `${seg.online} / ${seg.total}`;
            const offCount = seg.offline_seen || 0;
            const userCount = seg.has_user != null ? seg.has_user : (seg.hasUserOffline || 0);
            const unkCount = seg.unknown != null ? seg.unknown : (seg.unknownOffline || 0);
            b.title = `${seg.online} Online, ${offCount} Offline (Orange), ${userCount} User Ada (Biru), ${unkCount} Tidak Diketahui (Merah)`;
          }
        }
      });
      const bAll = document.getElementById('tab-badge-all');
      if (bAll) bAll.textContent = `${stats.online} / ${stats.total}`;
    }
  }

  function updateScannerUI(scanner) {
    if (!scanner) return;
    scannerState = scanner;

    if (scanner.isEnabled) {
      elBtnToggleScanner.className = 'btn btn-outline';
      elScannerBtnIcon.textContent = '⏸';
      elScannerBtnText.textContent = 'Jeda Scan';
    } else {
      elBtnToggleScanner.className = 'btn btn-primary';
      elScannerBtnIcon.textContent = '▶';
      elScannerBtnText.textContent = 'Mulai Scan';
    }

    if (scanner.intervalSec) {
      elIntervalSelect.value = String(scanner.intervalSec);
    }
    if (scanner.concurrency) {
      elConcurrencySelect.value = String(scanner.concurrency);
    }
  }

  // --- Real-time SSE Connection ---
  function connectSSE() {
    const evtSource = new EventSource('/api/events');

    evtSource.addEventListener('open', () => {
      elLiveIndicator.style.borderColor = 'rgba(16, 185, 129, 0.4)';
      elLiveText.textContent = 'SSE Live';
    });

    evtSource.addEventListener('init', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.stats) updateStatsUI(data.stats);
        if (data.scanner) updateScannerUI(data.scanner);
      } catch (err) {}
    });

    evtSource.addEventListener('stats', (e) => {
      try {
        const stats = JSON.parse(e.data);
        updateStatsUI(stats);
      } catch (err) {}
    });

    evtSource.addEventListener('scanner_state', (e) => {
      try {
        const scanner = JSON.parse(e.data);
        updateScannerUI(scanner);
      } catch (err) {}
    });

    evtSource.addEventListener('host_updated', (e) => {
      try {
        const update = JSON.parse(e.data);
        const host = hostsMap.get(update.ip);
        if (host) {
          Object.assign(host, update);
          updateSingleHostDOM(host);
          scheduleStatsUpdate();
        }
      } catch (err) {}
    });

    evtSource.addEventListener('host_metadata_updated', (e) => {
      try {
        const updated = JSON.parse(e.data);
        if (updated && updated.ip) {
          const host = hostsMap.get(updated.ip);
          if (host) {
            Object.assign(host, updated);
            updateSingleHostDOM(host);
            if (activeModalIp === host.ip) {
              renderModalData(host);
            }
            scheduleStatsUpdate();
          }
        }
      } catch (err) {}
    });

    evtSource.addEventListener('batch_start', (e) => {
      try {
        const batch = JSON.parse(e.data);
        elProgressBar.style.display = 'block';
        elProgressStatusText.textContent = `Memindai ${batch.segment}... (0 / ${batch.total} IP)`;
        elProgressPercentText.textContent = '0%';
        elProgressFill.style.width = '0%';
      } catch (err) {}
    });

    evtSource.addEventListener('batch_progress', (e) => {
      try {
        const batch = JSON.parse(e.data);
        elProgressBar.style.display = 'block';
        elProgressStatusText.textContent = `Memindai ${batch.segment}: ${batch.processed} / ${batch.total} IP (${batch.online}🟢, ${batch.offline}🔴)`;
        elProgressPercentText.textContent = `${batch.percent}%`;
        elProgressFill.style.width = `${batch.percent}%`;
      } catch (err) {}
    });

    evtSource.addEventListener('batch_complete', (e) => {
      try {
        const batch = JSON.parse(e.data);
        elProgressStatusText.textContent = `Selesai memindai ${batch.segment}: ${batch.online} Online, ${batch.offline} Offline.`;
        elProgressPercentText.textContent = '100%';
        elProgressFill.style.width = '100%';
        setTimeout(() => {
          elProgressBar.style.display = 'none';
        }, 3500);
      } catch (err) {}
    });

    evtSource.onerror = () => {
      elLiveIndicator.style.borderColor = 'rgba(239, 68, 68, 0.4)';
      elLiveText.textContent = 'Reconnecting...';
    };
  }

  // --- Filtering Logic ---
  function getFilteredHosts() {
    let list = Array.from(hostsMap.values());

    if (currentSegment !== 'all') {
      list = list.filter(h => h.segment === currentSegment);
    }

    if (currentStatus === 'online') {
      list = list.filter(h => h.status === 'online');
    } else if (currentStatus === 'offline' || currentStatus === 'orange' || currentStatus === 'offline_seen') {
      list = list.filter(h => h.status !== 'online' && h.ever_replied === 1);
    } else if (currentStatus === 'has_user' || currentStatus === 'blue' || currentStatus === 'never_online') {
      list = list.filter(h => h.status !== 'online' && h.ever_replied === 0 && hasUserName(h));
    } else if (currentStatus === 'unknown' || currentStatus === 'red' || currentStatus === 'never_replied') {
      list = list.filter(h => h.status !== 'online' && h.ever_replied === 0 && !hasUserName(h));
    }

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      list = list.filter(h => {
        return (
          h.ip.toLowerCase().includes(q) ||
          (h.nama_user && h.nama_user.toLowerCase().includes(q)) ||
          (h.unit_kerja && h.unit_kerja.toLowerCase().includes(q)) ||
          (h.no_pc && String(h.no_pc).includes(q))
        );
      });
    }

    if (uptimeSort) {
      list.sort((a, b) => {
        const aOn = a.status === 'online' && a.online_since ? new Date(a.online_since).getTime() : null;
        const bOn = b.status === 'online' && b.online_since ? new Date(b.online_since).getTime() : null;
        if (aOn === null && bOn === null) return 0;
        if (aOn === null) return 1;
        if (bOn === null) return -1;
        return uptimeSort === 'desc' ? aOn - bOn : bOn - aOn;
      });
    }

    return list;
  }

  // --- Render Views ---
  function renderView() {
    if (activeView === 'matrix') {
      renderMatrix();
    } else {
      renderTable();
    }
  }

  // 1. Render Matrix Heatmap
  function renderMatrix() {
    const filtered = getFilteredHosts();
    const allSegments = Array.from(new Set(Array.from(hostsMap.values()).map(h => h.segment))).sort();
    const activeSegments = currentSegment === 'all' ? allSegments : [currentSegment];

    let html = '';

    for (const seg of activeSegments) {
      const segHosts = filtered.filter(h => h.segment === seg);
      if (segHosts.length === 0 && searchQuery) continue;

      const onlineSeg = segHosts.filter(h => h.status === 'online').length;
      const offlineSeg = segHosts.filter(h => h.status !== 'online' && h.ever_replied === 1).length;
      const blueSeg = segHosts.filter(h => h.status !== 'online' && h.ever_replied === 0 && hasUserName(h)).length;
      const redSeg = segHosts.filter(h => h.status !== 'online' && h.ever_replied === 0 && !hasUserName(h)).length;

      html += `
        <div class="segment-matrix-block" id="matrix-block-${seg.replace(/\./g, '-')}">
          <div class="segment-matrix-header">
            <div class="seg-title">
              <span>Segment ${seg}</span>
            </div>
            <div class="seg-stats">
              <span class="seg-stat-chip chip-online">🟢 ${onlineSeg} Online</span>
              <span class="seg-stat-chip chip-offline">🟠 ${offlineSeg} Offline</span>
              <span class="seg-stat-chip chip-blue">🔵 ${blueSeg} User Ada</span>
              <span class="seg-stat-chip chip-down">🔴 ${redSeg} Tidak Diketahui</span>
              <button class="btn btn-primary btn-sm btn-scan-seg" data-segment="${seg}">⚡ Scan Subnet</button>
            </div>
          </div>
          <div class="matrix-grid">
      `;

      for (const h of segHosts) {
        const cls = getStatusClass(h);
        const lat = h.last_latency_ms != null ? `${h.last_latency_ms.toFixed(1)}ms` : '';
        const statusLabel = cls === 'online' ? '🟢 Online' : (cls === 'offline' ? '🟠 Offline (Terputus)' : (cls === 'has-user' ? '🔵 User Ada (Belum Online)' : '🔴 Tidak Diketahui (Belum Online)'));
        const title = `IP: ${h.ip}\nUser: ${h.nama_user || '(Tidak diketahui)'}\nUnit: ${h.unit_kerja || '-'}\nStatus: ${statusLabel}\nLast Seen: ${formatRelativeTime(h.last_seen)}`;

        html += `
          <div class="ip-cell ${cls}" id="cell-${h.ip.replace(/\./g, '-')}" data-ip="${h.ip}" title="${escapeHtml(title)}">
            <span class="cell-num">${h.host_num}</span>
            ${lat ? `<span class="cell-latency">${lat}</span>` : ''}
          </div>
        `;
      }

      html += `
          </div>
        </div>
      `;
    }

    if (!html) {
      html = `<div class="table-empty">Tidak ada host yang sesuai dengan filter pencarian.</div>`;
    }

    elMatrixWrapper.innerHTML = html;

    // Attach click events on cells
    elMatrixWrapper.querySelectorAll('.ip-cell').forEach(cell => {
      cell.addEventListener('click', () => {
        const ip = cell.getAttribute('data-ip');
        if (ip) openHostModal(ip);
      });
    });

    // Attach segment scan buttons
    elMatrixWrapper.querySelectorAll('.btn-scan-seg').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const seg = btn.getAttribute('data-segment');
        if (seg) triggerSegmentScan(seg);
      });
    });
  }

  // 2. Render Table View
  function renderTable() {
    const filtered = getFilteredHosts();
    elTableCountInfo.textContent = `Menampilkan ${filtered.length} dari ${hostsMap.size} total host`;

    if (filtered.length === 0) {
      elTableBody.innerHTML = '';
      elTableEmpty.style.display = 'block';
      return;
    }

    elTableEmpty.style.display = 'none';

    let html = '';
    for (const h of filtered) {
      const badge = getStatusBadge(h);
      const uptimeDur = formatUptimeDuration(h);
      const uptimeHtml = uptimeDur ? `<span style="color:var(--color-green);font-weight:600;">${uptimeDur}</span>` : '<span style="color:var(--text-muted)">-</span>';
      const latText = h.last_latency_ms != null ? `<span style="font-family:var(--font-mono);font-weight:600;color:var(--color-green)">${h.last_latency_ms.toFixed(2)} ms</span>` : '<span style="color:var(--text-muted)">-</span>';
      const lastSeenText = h.last_seen ? formatRelativeTime(h.last_seen) : '<span style="color:var(--color-red)">Belum pernah</span>';

      html += `
        <tr data-ip="${h.ip}">
          <td style="font-family:var(--font-mono);color:var(--text-muted);">${h.no_pc || '-'}</td>
          <td class="ip-text">${h.ip}</td>
          <td><strong>${h.nama_user || '-'}</strong></td>
          <td style="color:var(--text-secondary);">${h.unit_kerja || '-'}</td>
          <td>${badge}</td>
          <td style="font-size:12px;">${uptimeHtml}</td>
          <td style="font-size:12px;">${lastSeenText}</td>
          <td>${latText}</td>
          <td style="text-align:center;">
            <button class="btn btn-outline btn-sm btn-row-ping" data-ip="${h.ip}">⚡ Ping</button>
          </td>
        </tr>
      `;
    }

    elTableBody.innerHTML = html;

    // Row clicks
    elTableBody.querySelectorAll('tr').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.btn-row-ping')) return;
        const ip = row.getAttribute('data-ip');
        if (ip) openHostModal(ip);
      });
    });

    // Row ping clicks
    elTableBody.querySelectorAll('.btn-row-ping').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ip = btn.getAttribute('data-ip');
        btn.textContent = '...';
        btn.disabled = true;
        await pingSingleHost(ip);
        btn.textContent = '⚡ Ping';
        btn.disabled = false;
      });
    });
  }

  // Update single host in-place without re-rendering everything
  function updateSingleHostDOM(host) {
    const cls = getStatusClass(host);
    const statusLabel = cls === 'online' ? '🟢 Online' : (cls === 'offline' ? '🟠 Offline (Terputus)' : (cls === 'has-user' ? '🔵 User Ada (Belum Online)' : '🔴 Tidak Diketahui (Belum Online)'));

    // 1. Matrix Cell update
    const cellId = `cell-${host.ip.replace(/\./g, '-')}`;
    const cell = document.getElementById(cellId);
    if (cell) {
      cell.className = `ip-cell ${cls}`;
      const lat = host.last_latency_ms != null ? `${host.last_latency_ms.toFixed(1)}ms` : '';
      cell.innerHTML = `
        <span class="cell-num">${host.host_num}</span>
        ${lat ? `<span class="cell-latency">${lat}</span>` : ''}
      `;
      cell.title = `IP: ${host.ip}\nUser: ${host.nama_user || '(Tidak diketahui)'}\nUnit: ${host.unit_kerja || '-'}\nStatus: ${statusLabel}\nLast Seen: ${formatRelativeTime(host.last_seen)}`;
      
      // Flash animation
      cell.style.transform = 'scale(1.25)';
      setTimeout(() => { cell.style.transform = ''; }, 300);
    }

    // 2. Table Row update if present
    const row = document.querySelector(`tr[data-ip="${host.ip}"]`);
    if (row) {
      const userTd = row.children[2];
      const unitTd = row.children[3];
      const badgeTd = row.children[4];
      const uptimeTd = row.children[5];
      const lastSeenTd = row.children[6];
      const latTd = row.children[7];

      if (userTd) userTd.innerHTML = `<strong>${escapeHtml(host.nama_user || '-')}</strong>`;
      if (unitTd) unitTd.textContent = host.unit_kerja || '-';
      if (badgeTd) badgeTd.innerHTML = getStatusBadge(host);
      if (uptimeTd) {
        const uptimeDur = formatUptimeDuration(host);
        uptimeTd.innerHTML = uptimeDur ? `<span style="color:var(--color-green);font-weight:600;">${uptimeDur}</span>` : '<span style="color:var(--text-muted)">-</span>';
      }
      if (lastSeenTd) lastSeenTd.innerHTML = host.last_seen ? formatRelativeTime(host.last_seen) : '<span style="color:var(--color-red)">Belum pernah</span>';
      if (latTd) latTd.innerHTML = host.last_latency_ms != null ? `<span style="font-family:var(--font-mono);font-weight:600;color:var(--color-green)">${host.last_latency_ms.toFixed(2)} ms</span>` : '<span style="color:var(--text-muted)">-</span>';
    }

    // 3. Modal update if active
    if (activeModalIp === host.ip) {
      renderModalData(host);
    }
  }

  // --- Modal Operations ---
  async function openHostModal(ip) {
    activeModalIp = ip;
    elModalPingFeedback.style.display = 'none';
    elHostModal.style.display = 'flex';

    // Show initial cached data immediately
    const cachedHost = hostsMap.get(ip);
    if (cachedHost) {
      renderModalData(cachedHost);
    }

    // Fetch detailed info + history
    try {
      const res = await fetch(`/api/hosts/${ip}`);
      const data = await res.json();
      if (data.ok && data.host) {
        hostsMap.set(ip, data.host);
        renderModalData(data.host);
        updateSingleHostDOM(data.host);
      }
    } catch (err) {
      console.error('[Modal Load Error]', err);
    }
  }

  function renderModalData(host) {
    const cls = getStatusClass(host);
    elModalIp.textContent = host.ip;
    elModalUser.textContent = host.nama_user || 'Tidak ada data user';
    elModalUnit.textContent = host.unit_kerja || 'Tidak ada unit kerja';
    elModalNoPc.textContent = host.no_pc ? `PC #${host.no_pc}` : '-';
    elModalSegment.textContent = host.segment;

    // Populate edit fields
    if (elModalInputUser) elModalInputUser.value = host.nama_user || '';
    if (elModalInputUnit) elModalInputUnit.value = host.unit_kerja || '';
    if (elModalSaveFeedback) elModalSaveFeedback.style.display = 'none';

    if (cls === 'online') {
      elModalBadge.className = 'modal-status-badge badge-green';
      elModalBadge.textContent = '🟢 ONLINE';
      elModalReplyStatus.innerHTML = '<span style="color:var(--color-green)">Berhasil Reply (Online)</span>';
    } else if (cls === 'offline') {
      elModalBadge.className = 'modal-status-badge badge-orange';
      elModalBadge.textContent = '🟠 OFFLINE (TERPUTUS)';
      elModalReplyStatus.innerHTML = '<span style="color:var(--color-orange)">Pernah Online Sebelumnya (Saat Ini Putus / RTO)</span>';
    } else if (cls === 'has-user') {
      elModalBadge.className = 'modal-status-badge badge-blue';
      elModalBadge.textContent = '🔵 USER TERDATA (BELUM ONLINE)';
      elModalReplyStatus.innerHTML = `<span style="color:var(--color-blue)">Nama Terdaftar: <strong>${escapeHtml(host.nama_user)}</strong> (Belum Pernah Reply)</span>`;
    } else {
      elModalBadge.className = 'modal-status-badge badge-red';
      elModalBadge.textContent = '🔴 TIDAK DIKETAHUI (BELUM ONLINE)';
      elModalReplyStatus.innerHTML = '<span style="color:var(--color-red)">Nama Perangkat/User Tidak Diketahui (Belum Pernah Reply)</span>';
    }

    elModalLatency.textContent = host.last_latency_ms != null ? `${host.last_latency_ms.toFixed(2)} ms` : '-';
    if (elModalUptime) {
      const uptimeDur = formatUptimeDuration(host);
      if (uptimeDur) {
        const sinceClean = formatFullDateTime(host.online_since).replace(/\s*\([^)]*\)$/, '');
        elModalUptime.innerHTML = `<span style="color:var(--color-green);font-weight:600;">${uptimeDur}</span> <span style="color:var(--text-muted);font-size:12px;">(sejak ${sinceClean})</span>`;
      } else {
        elModalUptime.innerHTML = '<span style="color:var(--text-muted)">-</span>';
      }
    }
    elModalLastSeen.textContent = formatFullDateTime(host.last_seen);
    elModalLastChecked.textContent = formatFullDateTime(host.last_checked);
    elModalTotalPings.textContent = `${host.total_pings} kali`;

    const successRate = host.total_pings > 0 ? Math.round((host.successful_pings / host.total_pings) * 100) : 0;
    elModalSuccessRate.textContent = `${successRate}% (${host.successful_pings}/${host.total_pings}) • Gagal Beruntun: ${host.consecutive_fails}`;

    // Render history
    if (Array.isArray(host.history) && host.history.length > 0) {
      let hHtml = '';
      for (const h of host.history) {
        const isUp = h.status === 'online';
        const lat = h.latency_ms != null ? `${h.latency_ms.toFixed(2)} ms` : 'RTO / 100% loss';
        hHtml += `
          <div class="history-item">
            <span class="${isUp ? 'history-status-up' : 'history-status-down'}">${isUp ? '● SUCCESS' : '✕ TIMEOUT'}</span>
            <span>${lat}</span>
            <span style="color:var(--text-muted)">${formatRelativeTime(h.timestamp)}</span>
          </div>
        `;
      }
      elModalHistoryList.innerHTML = hHtml;
    } else {
      elModalHistoryList.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:8px;">Belum ada riwayat ping terekam.</div>`;
    }
  }

  function closeModal() {
    elHostModal.style.display = 'none';
    activeModalIp = null;
  }

  // --- Actions ---
  async function pingSingleHost(ip) {
    try {
      const res = await fetch(`/api/ping/${ip}`, { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.result) {
        const host = data.result.host;
        if (host) {
          hostsMap.set(ip, host);
          updateSingleHostDOM(host);
        }
        return data.result;
      }
    } catch (err) {
      console.error('[Ping Error]', err);
    }
    return null;
  }

  async function triggerSegmentScan(segment) {
    try {
      elProgressBar.style.display = 'block';
      elProgressStatusText.textContent = `Memulai pemindaian ${segment}...`;
      await fetch('/api/scanner/scan-segment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segment })
      });
    } catch (err) {
      console.error('[Scan Trigger Error]', err);
    }
  }

  async function toggleScanner() {
    const action = scannerState.isEnabled ? 'pause' : 'start';
    try {
      const res = await fetch(`/api/scanner/${action}`, { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        updateScannerUI(data.status);
      }
    } catch (err) {
      console.error('[Toggle Scanner Error]', err);
    }
  }

  async function updateSettings(partial) {
    try {
      const res = await fetch('/api/scanner/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial)
      });
      const data = await res.json();
      if (data.ok) {
        updateScannerUI(data.status);
      }
    } catch (err) {
      console.error('[Update Settings Error]', err);
    }
  }

  // --- Event Listeners ---
  function initEvents() {
    // Segment tabs
    elSegmentTabs.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        elSegmentTabs.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentSegment = btn.getAttribute('data-segment') || 'all';
        renderView();
        refreshStats();
      });
    });

    // Search input
    elSearchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value.trim();
      elSearchClear.style.display = searchQuery ? 'block' : 'none';
      renderView();
    });

    elSearchClear.addEventListener('click', () => {
      elSearchInput.value = '';
      searchQuery = '';
      elSearchClear.style.display = 'none';
      renderView();
    });

    // Status filter pills
    elStatusFilters.querySelectorAll('.filter-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        elStatusFilters.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        currentStatus = pill.getAttribute('data-status') || 'all';
        renderView();
      });
    });

    // View switchers
    elBtnViewMatrix.addEventListener('click', () => {
      activeView = 'matrix';
      elBtnViewMatrix.classList.add('active');
      elBtnViewTable.classList.remove('active');
      elViewMatrixContainer.style.display = 'block';
      elViewTableContainer.style.display = 'none';
      renderView();
    });

    elBtnViewTable.addEventListener('click', () => {
      activeView = 'table';
      elBtnViewTable.classList.add('active');
      elBtnViewMatrix.classList.remove('active');
      elViewTableContainer.style.display = 'block';
      elViewMatrixContainer.style.display = 'none';
      renderView();
    });

    // Controls
    elBtnToggleScanner.addEventListener('click', toggleScanner);

    elBtnScanNow.addEventListener('click', () => {
      triggerSegmentScan(currentSegment);
    });

    elIntervalSelect.addEventListener('change', (e) => {
      updateSettings({ intervalSec: parseInt(e.target.value, 10) });
    });

    elConcurrencySelect.addEventListener('change', (e) => {
      updateSettings({ concurrency: parseInt(e.target.value, 10) });
    });

    // Modal
    if (elThSortUptime) {
      elThSortUptime.addEventListener('click', () => {
        if (uptimeSort === null) uptimeSort = 'desc';
        else if (uptimeSort === 'desc') uptimeSort = 'asc';
        else uptimeSort = null;

        if (elUptimeSortIcon) {
          elUptimeSortIcon.textContent = uptimeSort === 'desc' ? '↓ Terlama' : (uptimeSort === 'asc' ? '↑ Tersebentar' : '↕');
          elUptimeSortIcon.style.opacity = uptimeSort ? '1' : '0.6';
          elUptimeSortIcon.style.color = uptimeSort ? 'var(--color-green)' : '';
        }
        renderTable();
      });
    }

    elModalCloseBtn.addEventListener('click', closeModal);
    elHostModal.addEventListener('click', (e) => {
      if (e.target === elHostModal) closeModal();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && elHostModal.style.display === 'flex') {
        closeModal();
      }
    });

    // Save Metadata (Capt's feature: Edit Nama Perangkat & Unit Kerja)
    if (elModalBtnSaveMeta) {
      elModalBtnSaveMeta.addEventListener('click', async () => {
        if (!activeModalIp) return;
        const newName = elModalInputUser ? elModalInputUser.value.trim() : '';
        const newUnit = elModalInputUnit ? elModalInputUnit.value.trim() : '';

        elModalBtnSaveMeta.disabled = true;
        elModalSaveIcon.textContent = '⏳';
        elModalSaveFeedback.style.display = 'none';

        try {
          const res = await fetch(`/api/hosts/${activeModalIp}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nama_user: newName, unit_kerja: newUnit })
          });
          const data = await res.json();
          if (data.ok && data.host) {
            hostsMap.set(activeModalIp, data.host);
            updateSingleHostDOM(data.host);
            renderModalData(data.host);
            renderView();
            elModalSaveFeedback.className = 'save-feedback success';
            elModalSaveFeedback.textContent = '✅ Berhasil disimpan!';
            elModalSaveFeedback.style.display = 'inline-block';
          } else {
            elModalSaveFeedback.className = 'save-feedback error';
            elModalSaveFeedback.textContent = '❌ Gagal menyimpan.';
            elModalSaveFeedback.style.display = 'inline-block';
          }
        } catch (err) {
          elModalSaveFeedback.className = 'save-feedback error';
          elModalSaveFeedback.textContent = '❌ Terjadi kesalahan jaringan.';
          elModalSaveFeedback.style.display = 'inline-block';
        } finally {
          elModalBtnSaveMeta.disabled = false;
          elModalSaveIcon.textContent = '💾';
        }
      });
    }

    elModalPingBtn.addEventListener('click', async () => {
      if (!activeModalIp) return;
      elModalPingBtn.disabled = true;
      elModalPingIcon.textContent = '⏳';
      elModalPingFeedback.style.display = 'none';

      const result = await pingSingleHost(activeModalIp);

      elModalPingBtn.disabled = false;
      elModalPingIcon.textContent = '⚡';

      if (result) {
        elModalPingFeedback.style.display = 'block';
        if (result.success) {
          elModalPingFeedback.className = 'ping-feedback-banner success';
          elModalPingFeedback.textContent = `✅ Ping Berhasil! Latensi: ${result.latency_ms.toFixed(2)} ms (Status berubah jadi Hijau)`;
        } else {
          elModalPingFeedback.className = 'ping-feedback-banner failure';
          elModalPingFeedback.textContent = `❌ Host Tidak Merespons (RTO / 100% packet loss)`;
        }
        // Refresh modal history
        const refreshed = hostsMap.get(activeModalIp);
        if (refreshed) renderModalData(refreshed);
      }
    });
  }

  // Periodically refresh Uptime & Last Seen in Table mode so durations stay realtime
  setInterval(() => {
    if (activeView !== 'table') return;
    const rows = elTableBody ? elTableBody.querySelectorAll('tr[data-ip]') : [];
    rows.forEach((row) => {
      const ip = row.getAttribute('data-ip');
      const host = hostsMap.get(ip);
      if (!host) return;
      const uptimeTd = row.children[5];
      const lastSeenTd = row.children[6];
      if (uptimeTd) {
        const uptimeDur = formatUptimeDuration(host);
        uptimeTd.innerHTML = uptimeDur ? `<span style="color:var(--color-green);font-weight:600;">${uptimeDur}</span>` : '<span style="color:var(--text-muted)">-</span>';
      }
      if (lastSeenTd) {
        lastSeenTd.innerHTML = host.last_seen ? formatRelativeTime(host.last_seen) : '<span style="color:var(--color-red)">Belum pernah</span>';
      }
    });
  }, 10000);

  // Expose Global Helper API for Voice Navigation System
  window.ipSentinel = {
    openHostModal: (ip) => openHostModal(ip),
    closeHostModal: () => {
      if (elHostModal) elModalCloseBtn.click();
    },
    setSearch: (query) => {
      elSearchInput.value = query;
      elSearchInput.dispatchEvent(new Event('input'));
    },
    clearSearch: () => elSearchClear.click(),
    switchView: (view) => {
      if (view === 'matrix') elBtnViewMatrix.click();
      else if (view === 'table') elBtnViewTable.click();
    },
    switchSegment: (seg) => {
      let targetBtn = elSegmentTabs.querySelector(`[data-segment="${seg}"]`);
      if (!targetBtn && !seg.endsWith('.x') && seg !== 'all') {
        targetBtn = elSegmentTabs.querySelector(`[data-segment="192.168.${seg}.x"]`);
      }
      if (targetBtn) targetBtn.click();
    },
    filterStatus: (st) => {
      const btn = elStatusFilters.querySelector(`[data-status="${st}"]`);
      if (btn) btn.click();
    },
    setEditUser: (val) => {
      if (elModalInputUser) {
        elModalInputUser.value = val;
        elModalInputUser.dispatchEvent(new Event('input'));
      }
    },
    setEditUnit: (val) => {
      if (elModalInputUnit) {
        elModalInputUnit.value = val;
        elModalInputUnit.dispatchEvent(new Event('input'));
      }
    },
    saveCurrentModal: () => {
      if (elModalBtnSaveMeta) elModalBtnSaveMeta.click();
    },
    pingCurrentModal: () => {
      if (elModalPingBtn) elModalPingBtn.click();
    },
    toggleScanner: () => elBtnToggleScanner.click(),
    scanNow: () => elBtnScanNow.click(),
    getActiveModalIp: () => activeModalIp,
    getHostsMap: () => hostsMap
  };

  // Init
  initEvents();
  loadInitialData();
  connectSSE();

})();
