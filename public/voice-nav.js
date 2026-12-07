/**
 * voice-nav.js - Voice Navigation & Audio Listener System for IP Segment Sentinel
 * Cross-platform Speech Recognition (Web Speech API) & Audio Synthesizer (Web Audio API)
 * Supports PC (Chrome, Edge) & Mobile Android (Chrome Mobile, Samsung Internet)
 * Zero external npm / cloud dependencies (pure native browser APIs)
 */

(function () {
  'use strict';

  // Check browser support for SpeechRecognition
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const isSpeechSupported = Boolean(SpeechRecognition);

  // Audio Context for synthetic sound chimes (Earcons)
  let audioCtx = null;
  function getAudioContext() {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        audioCtx = new AudioContextClass();
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    return audioCtx;
  }

  // Play synthetic feedback chime tones
  function playChime(type) {
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.connect(gain);
      gain.connect(ctx.destination);

      if (type === 'start') {
        // Soft listening bell (660 Hz)
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, now);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
        osc.start(now);
        osc.stop(now + 0.18);
      } else if (type === 'success') {
        // Harmonic two-tone ascending chime (880 Hz -> 1760 Hz)
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.exponentialRampToValueAtTime(1760, now + 0.15);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.start(now);
        osc.stop(now + 0.25);
      } else if (type === 'error') {
        // Low double buzz (330 Hz -> 220 Hz)
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(330, now);
        osc.frequency.linearRampToValueAtTime(220, now + 0.2);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.start(now);
        osc.stop(now + 0.22);
      } else if (type === 'edit') {
        // Short crisp click (1200 Hz)
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1200, now);
        gain.gain.setValueAtTime(0.1, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
        osc.start(now);
        osc.stop(now + 0.1);
      }
    } catch (e) {
      console.warn('Audio chime error:', e);
    }
  }

  // Voice feedback (Text to Speech)
  function speakResponse(text) {
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'id-ID';
      u.rate = 1.05;
      u.pitch = 1.0;
      u.volume = 0.85;
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }

  // DOM Elements
  let elFabBtn = null;
  let elVoiceHud = null;
  let elHudStatus = null;
  let elHudTranscript = null;
  let elHudClose = null;
  let elHudPulse = null;
  let elHelpModal = null;
  let elAddHostModal = null;

  // Recognition state
  let recognition = null;
  let isListening = false;
  let shouldRestart = false;
  let restartTimeout = null;
  let hudResetTimer = null;
  let interimWatchdogTimer = null;
  let lastInterimText = '';
  let playStartChimeNext = false;
  const DEFAULT_HUD_HINT = 'Katakan: "Cari Kasir", "Buka Matrix", atau "Filter Hijau"...';

  // Normalizer: Convert spoken numbers to digits & IPv4 strings
  const numberWordsMap = {
    'nol': '0', 'kosong': '0',
    'satu': '1',
    'dua': '2',
    'tiga': '3',
    'empat': '4',
    'lima': '5',
    'enam': '6',
    'tujuh': '7',
    'delapan': '8',
    'sembilan': '9',
    'sepuluh': '10',
    'sebelas': '11',
    'titik': '.', 'dot': '.', 'point': '.'
  };

  function normalizeSpokenText(text) {
    let lower = text.toLowerCase().trim();
    // Replace spoken number words
    for (const [word, digit] of Object.entries(numberWordsMap)) {
      const reg = new RegExp(`\\b${word}\\b`, 'gi');
      lower = lower.replace(reg, digit);
    }
    // Clean spaces around dots for IP format (e.g., "192 . 168 . 1 . 50" -> "192.168.1.50")
    lower = lower.replace(/\s*\.\s*/g, '.');
    return lower;
  }

  function extractIpCandidate(text) {
    const normalized = normalizeSpokenText(text);
    // 1. Full IP format: 192.168.X.Y
    const fullMatch = normalized.match(/(192\.168\.\d{1,3}\.\d{1,3})/);
    if (fullMatch) return fullMatch[1];

    // 2. Short segment format: e.g. "1.50" -> "192.168.1.50"
    const shortMatch = normalized.match(/\b([0-7])\.(\d{1,3})\b/);
    if (shortMatch) {
      return `192.168.${shortMatch[1]}.${shortMatch[2]}`;
    }

    // 3. Single host number: e.g. "50" or "host 50" -> infer from active segment
    const singleMatch = normalized.match(/\b(?:ip|host)?\s*(\d{1,3})\b/);
    if (singleMatch) {
      const num = parseInt(singleMatch[1], 10);
      if (num >= 1 && num <= 254) {
        // Check current segment tab or fallback to 192.168.0.x
        let segPrefix = '192.168.0';
        const activeTab = document.querySelector('#segment-tabs .tab-btn.active');
        if (activeTab) {
          const segVal = activeTab.getAttribute('data-segment');
          if (segVal && segVal !== 'all') {
            segPrefix = segVal.replace('.x', '');
          }
        }
        return `${segPrefix}.${num}`;
      }
    }
    return null;
  }

  // --- Voice Command Execution Engine ---
  function executeVoiceCommand(rawTranscript) {
    const text = rawTranscript.trim();
    const lower = text.toLowerCase();
    const normalized = normalizeSpokenText(text);
    console.log(`[VoiceNav] Raw: "${rawTranscript}" | Normalized: "${normalized}"`);

    // Update HUD transcript
    if (elHudTranscript) {
      elHudTranscript.textContent = `"${text}"`;
    }

    const api = window.ipSentinel;
    if (!api) {
      console.warn('[VoiceNav] ipSentinel API not found');
      return;
    }

    // 1. HELP / BANTUAN
    if (/(?:bantuan|panduan suara|petunjuk suara|help)/i.test(lower)) {
      openVoiceHelpModal();
      playChime('success');
      speakResponse('Panduan perintah suara dibuka');
      return;
    }
    if (/(?:tutup bantuan|tutup panduan)/i.test(lower)) {
      closeVoiceHelpModal();
      playChime('success');
      return;
    }

    // 2. VIEW SWITCHING (Matrix vs Table)
    if (/(?:tampilan|buka|mode)?\s*(?:matrix|matriks|grid)/i.test(lower)) {
      api.switchView('matrix');
      playChime('success');
      showHudFeedback('Tampilan Matrix Grid');
      speakResponse('Mode Matrix');
      return;
    }
    if (/(?:tampilan|buka|mode)?\s*(?:tabel|table|list|daftar)/i.test(lower)) {
      api.switchView('table');
      playChime('success');
      showHudFeedback('Tampilan Tabel Lengkap');
      speakResponse('Mode Tabel');
      return;
    }

    // 3. SUBNET SEGMENT SWITCHING (0.x to 7.x, or All)
    if (/(?:semua segment|semua subnet|tampilkan semua segment|all segment)/i.test(lower)) {
      api.switchSegment('all');
      playChime('success');
      showHudFeedback('Menampilkan Semua Segment');
      speakResponse('Semua segment');
      return;
    }

    const segMatch = normalized.match(/(?:pindah|ganti|buka|lihat|ke)?\s*segment\s*([0-7]|nol|satu|dua|tiga|empat|lima|enam|tujuh)/i);
    if (segMatch) {
      let segNum = segMatch[1];
      const wordToNum = { 'nol': '0', 'satu': '1', 'dua': '2', 'tiga': '3', 'empat': '4', 'lima': '5', 'enam': '6', 'tujuh': '7' };
      if (wordToNum[segNum] !== undefined) segNum = wordToNum[segNum];
      api.switchSegment(`192.168.${segNum}.x`);
      playChime('success');
      showHudFeedback(`Segment 192.168.${segNum}.x`);
      speakResponse(`Segment ${segNum}`);
      return;
    }

    // 4. STATUS FILTERING (4-Color Status Matrix)
    if (/(?:filter|tampilkan)?\s*(?:yang)?\s*(?:online|aktif|hidup|hijau)/i.test(lower)) {
      api.filterStatus('online');
      playChime('success');
      showHudFeedback('Filter: 🟢 Online (Hijau)');
      speakResponse('Filter host online');
      return;
    }
    if (/(?:filter|tampilkan)?\s*(?:yang)?\s*(?:offline|mati|down|orange|oranye|terputus)/i.test(lower)) {
      api.filterStatus('offline');
      playChime('success');
      showHudFeedback('Filter: 🟠 Offline (Orange)');
      speakResponse('Filter host offline');
      return;
    }
    if (/(?:filter|tampilkan)?\s*(?:yang)?\s*(?:user ada|ada user|nama ada|biru|bernama)/i.test(lower)) {
      api.filterStatus('has_user');
      playChime('success');
      showHudFeedback('Filter: 🔵 User Ada (Biru)');
      speakResponse('Filter user ada');
      return;
    }
    if (/(?:filter|tampilkan)?\s*(?:yang)?\s*(?:tidak diketahui|unknown|tanpa nama|merah|kosong)/i.test(lower)) {
      api.filterStatus('unknown');
      playChime('success');
      showHudFeedback('Filter: 🔴 Tidak Diketahui (Merah)');
      speakResponse('Filter belum diketahui');
      return;
    }
    if (/(?:semua status|reset filter|hapus filter|semua filter)/i.test(lower)) {
      api.filterStatus('all');
      playChime('success');
      showHudFeedback('Filter: Semua Status');
      speakResponse('Semua status');
      return;
    }

    // 5. SEARCH ENGINE (Voice-driven filter)
    if (/(?:bersihkan cari|hapus cari|reset cari|hapus pencarian|batal cari)/i.test(lower)) {
      api.clearSearch();
      playChime('success');
      showHudFeedback('Pencarian Dikosongkan');
      speakResponse('Pencarian dibersihkan');
      return;
    }

    const searchMatch = lower.match(/(?:cari|temukan|search|pencarian)\s+(.+)/i);
    if (searchMatch) {
      let query = searchMatch[1].trim();
      // If query is spoken IP, normalize it
      const ipCand = extractIpCandidate(query);
      if (ipCand) query = ipCand;
      api.setSearch(query);
      playChime('success');
      showHudFeedback(`Mencari: "${query}"`);
      speakResponse(`Mencari ${query}`);
      return;
    }

    // 6. EDITING HOST DETAILS (Inside Host Modal)
    const activeIp = api.getActiveModalIp();
    const isModalOpen = Boolean(document.getElementById('host-modal').style.display !== 'none');

    if (isModalOpen) {
      // Edit User / Device Name
      const nameMatch = lower.match(/(?:ubah|ganti|isi|set)?\s*nama\s*(?:perangkat|user)?\s*(?:jadi|menjadi|ke)?\s*(.+)/i);
      if (nameMatch) {
        const newName = nameMatch[1].trim();
        api.setEditUser(newName);
        playChime('edit');
        showHudFeedback(`Nama: "${newName}"`);
        speakResponse(`Nama diubah ke ${newName}`);
        return;
      }

      // Edit Unit Kerja / Room
      const unitMatch = lower.match(/(?:ubah|ganti|isi|set)?\s*unit\s*(?:kerja|ruangan|ruang)?\s*(?:jadi|menjadi|ke)?\s*(.+)/i);
      if (unitMatch) {
        const newUnit = unitMatch[1].trim();
        api.setEditUnit(newUnit);
        playChime('edit');
        showHudFeedback(`Unit: "${newUnit}"`);
        speakResponse(`Unit diubah ke ${newUnit}`);
        return;
      }

      // Save Changes
      if (/(?:simpan perubahan|simpan data|simpan|save)/i.test(lower)) {
        api.saveCurrentModal();
        playChime('success');
        showHudFeedback('💾 Data Berhasil Disimpan!');
        speakResponse('Data perangkat disimpan');
        return;
      }

      // Test Instant Ping
      if (/(?:tes ping|ping sekarang|uji koneksi|ping host)/i.test(lower)) {
        api.pingCurrentModal();
        playChime('edit');
        showHudFeedback(`⚡ Memverifikasi Ping IP ${activeIp}...`);
        speakResponse('Melakukan ping instan');
        return;
      }

      // Close Modal
      if (/(?:tutup modal|tutup popup|kembali|selesai|tutup)/i.test(lower)) {
        api.closeHostModal();
        playChime('success');
        showHudFeedback('Modal Ditutup');
        speakResponse('Modal ditutup');
        return;
      }
    }

    // 7. OPENING / INSPECTING HOST MODAL
    const openMatch = lower.match(/(?:pilih|buka|lihat|inspeksi|detail)\s+(?:ip|host)?\s*(.+)/i);
    if (openMatch) {
      const candidate = extractIpCandidate(openMatch[1]);
      if (candidate) {
        api.openHostModal(candidate);
        playChime('success');
        showHudFeedback(`Membuka Host: ${candidate}`);
        speakResponse(`Membuka host ${candidate}`);
        return;
      }
    }

    // 8. ADD HOST / RESERVATION
    if (/(?:buka tambah ip|tambah ip baru|tambah host|buat reservasi)/i.test(lower)) {
      openAddHostModal();
      playChime('success');
      showHudFeedback('Form Tambah IP Dibuka');
      speakResponse('Form tambah host dibuka');
      return;
    }

    const addMatch = normalized.match(/(?:tambah|tambahkan)\s+(?:ip|host)?\s*([0-9\.]+)(?:\s+nama\s+([^,]+))?(?:\s+unit\s+(.+))?/i);
    if (addMatch) {
      const addIp = extractIpCandidate(addMatch[1]);
      const addName = addMatch[2] ? addMatch[2].trim() : '';
      const addUnit = addMatch[3] ? addMatch[3].trim() : '';
      openAddHostModal({ ip: addIp, nama_user: addName, unit_kerja: addUnit });
      playChime('success');
      showHudFeedback(`Tambah IP: ${addIp}`);
      speakResponse(`Form tambah IP ${addIp} siap disimpan`);
      return;
    }

    // 9. SCANNER CONTROLS
    if (/(?:jeda scan|hentikan scan|pause scanner|stop scan)/i.test(lower)) {
      api.toggleScanner();
      playChime('success');
      showHudFeedback('Scanner Dijeda');
      speakResponse('Scanner dijeda');
      return;
    }
    if (/(?:lanjut scan|mulai scan|resume scanner|aktifkan scan)/i.test(lower)) {
      api.toggleScanner();
      playChime('success');
      showHudFeedback('Scanner Dilanjutkan');
      speakResponse('Scanner dilanjutkan');
      return;
    }
    if (/(?:scan sekarang|pindai sekarang|jalankan scan)/i.test(lower)) {
      api.scanNow();
      playChime('success');
      showHudFeedback('⚡ Pemindaian Dimulai!');
      speakResponse('Memindai jaringan sekarang');
      return;
    }

    // If no match found
    playChime('error');
    showHudFeedback(`Perintah tidak dikenali: "${text}"`, true);
  }

  // --- UI Helpers & HUD Controls ---
  function resetHudIdle() {
    if (!(isListening || shouldRestart)) return;
    if (elHudStatus) {
      elHudStatus.textContent = '🎙️ Mendengarkan...';
      elHudStatus.style.color = '#38bdf8';
    }
    if (elHudTranscript) {
      elHudTranscript.textContent = DEFAULT_HUD_HINT;
      elHudTranscript.classList.remove('interim');
    }
  }

  function showHudFeedback(message, isError = false) {
    if (!elHudStatus) return;
    clearTimeout(hudResetTimer);
    elHudStatus.textContent = isError ? `⚠️ ${message}` : `✅ ${message}`;
    elHudStatus.style.color = isError ? 'var(--color-orange, #f97316)' : 'var(--color-green, #10b981)';

    hudResetTimer = setTimeout(() => {
      resetHudIdle();
    }, 2500);
  }

  function updateFabVisuals() {
    const active = isListening || shouldRestart;
    const headerBtn = document.getElementById('btn-voice-header');
    if (headerBtn) {
      if (active) {
        headerBtn.classList.add('btn-primary');
        headerBtn.classList.remove('btn-outline');
        headerBtn.innerHTML = '<span>🎙️ Voice Aktif</span>';
      } else {
        headerBtn.classList.remove('btn-primary');
        headerBtn.classList.add('btn-outline');
        headerBtn.innerHTML = '<span>🎙️ Voice Control</span>';
      }
    }
    if (!elFabBtn) return;
    if (active) {
      elFabBtn.classList.add('active', 'listening');
      elFabBtn.title = 'Voice Navigation Aktif (Klik untuk Jeda)';
      if (elVoiceHud) elVoiceHud.style.display = 'flex';
    } else {
      elFabBtn.classList.remove('active', 'listening');
      elFabBtn.title = 'Voice Navigation Siaga (Klik untuk Bicara)';
      if (elVoiceHud) elVoiceHud.style.display = 'none';
      clearTimeout(hudResetTimer);
      clearTimeout(interimWatchdogTimer);
    }
  }

  // --- Speech Recognition Lifecycle ---
  function initRecognition() {
    if (!isSpeechSupported) {
      console.warn('[VoiceNav] Web Speech Recognition is not supported in this browser.');
      return;
    }

    recognition = new SpeechRecognition();
    recognition.lang = 'id-ID';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isListening = true;
      updateFabVisuals();
      if (playStartChimeNext) {
        playStartChimeNext = false;
        playChime('start');
        resetHudIdle();
      }
      console.log('[VoiceNav] Audio Listener started');
    };

    recognition.onresult = (event) => {
      let interimTranscript = '';
      let finalTranscript = '';

      for (let i = event.resultIndex; i < event.results.length; ++i) {
        const item = event.results[i];
        if (item.isFinal) {
          finalTranscript += item[0].transcript;
        } else {
          interimTranscript += item[0].transcript;
        }
      }

      if (interimTranscript.trim()) {
        lastInterimText = interimTranscript.trim();
        if (elHudTranscript) {
          elHudTranscript.textContent = `"${lastInterimText}"`;
          elHudTranscript.classList.add('interim');
        }
        // Watchdog: if mobile/desktop SpeechRecognition stalls on interim without finalizing
        clearTimeout(interimWatchdogTimer);
        interimWatchdogTimer = setTimeout(() => {
          const stalled = lastInterimText;
          lastInterimText = '';
          if (stalled && (isListening || shouldRestart)) {
            if (elHudTranscript) elHudTranscript.classList.remove('interim');
            executeVoiceCommand(stalled);
            // Softly recycle recognition session so old audio buffer doesn't stay stuck
            if (shouldRestart && recognition) {
              try {
                recognition.stop();
              } catch (e) {}
            }
          }
        }, 2500);
      }

      if (finalTranscript.trim()) {
        clearTimeout(interimWatchdogTimer);
        lastInterimText = '';
        if (elHudTranscript) {
          elHudTranscript.classList.remove('interim');
        }
        executeVoiceCommand(finalTranscript);
      }
    };

    recognition.onerror = (event) => {
      console.warn('[VoiceNav] Recognition error:', event.error);
      clearTimeout(interimWatchdogTimer);
      lastInterimText = '';
      if (event.error === 'not-allowed') {
        isListening = false;
        shouldRestart = false;
        updateFabVisuals();
        showPermissionDeniedModal(false);
      } else if (event.error === 'network') {
        showHudFeedback('Masalah koneksi pengenal suara', true);
      } else if (event.error === 'no-speech' || event.error === 'aborted') {
        resetHudIdle();
      }
    };

    recognition.onend = () => {
      isListening = false;
      clearTimeout(interimWatchdogTimer);
      lastInterimText = '';
      updateFabVisuals();
      console.log('[VoiceNav] Recognition ended');

      // Auto-restart if user wanted continuous listening
      if (shouldRestart) {
        clearTimeout(restartTimeout);
        restartTimeout = setTimeout(() => {
          if (shouldRestart) {
            try {
              recognition.start();
            } catch (e) {
              console.warn('[VoiceNav] Restart error:', e);
            }
          }
        }, 300);
      }
    };
  }

  // Request Microphone Permission (PC & Android compliance)
  async function startListeningWithPermission() {
    getAudioContext();

    if (!window.isSecureContext) {
      showPermissionDeniedModal(true);
      return;
    }

    if (!isSpeechSupported) {
      alert('Browser ini belum mendukung Web Speech API (Pengenalan Suara). Gunakan browser Google Chrome / Edge terbaru dan buka https://ip-sentinel.printshare.my.id/');
      return;
    }

    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        // Explicit user gesture permission request for Android & PC Chrome
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(t => t.stop()); // close raw mic stream to avoid battery drain
      }
      localStorage.setItem('sentinel_mic_granted', '1');
    } catch (err) {
      console.warn('[VoiceNav] Mic permission denied or not available:', err);
      showPermissionDeniedModal(false);
      return;
    }

    if (!recognition) {
      initRecognition();
    }

    shouldRestart = true;
    playStartChimeNext = true;
    try {
      recognition.start();
    } catch (e) {
      console.warn('[VoiceNav] Start failed (maybe already running):', e);
    }
  }

  function stopListening() {
    shouldRestart = false;
    playStartChimeNext = false;
    clearTimeout(restartTimeout);
    clearTimeout(hudResetTimer);
    clearTimeout(interimWatchdogTimer);
    lastInterimText = '';
    if (recognition) {
      try {
        recognition.stop();
      } catch (e) {}
    }
    isListening = false;
    updateFabVisuals();
  }

  function toggleListening() {
    if (isListening) {
      stopListening();
      playChime('start');
    } else {
      startListeningWithPermission();
    }
  }

  // --- Modal Helpers ---
  function showPermissionDeniedModal(isInsecureHttp = false) {
    let modal = document.getElementById('voice-perm-modal');
    if (modal) modal.remove();

    modal = document.createElement('div');
    modal.id = 'voice-perm-modal';
    modal.className = 'modal-backdrop';
    const currentOrigin = window.location.origin;

    if (isInsecureHttp || !window.isSecureContext) {
      modal.innerHTML = `
        <div class="modal-card" style="max-width: 480px;">
          <div class="modal-header">
            <h2 class="modal-title">🔒 Butuh Akses HTTPS untuk Mikrofon</h2>
            <button class="modal-close" onclick="document.getElementById('voice-perm-modal').style.display='none'">&times;</button>
          </div>
          <div class="modal-body">
            <p style="margin-bottom: 12px; color: var(--text-muted);">
              Browser modern (Chrome PC &amp; Android) memblokir akses mikrofon pada koneksi <code>http://</code> LAN (<code>${currentOrigin}</code>).
            </p>
            <div style="background: rgba(15, 23, 42, 0.6); padding: 12px; border-radius: 8px; border-left: 4px solid #38bdf8; margin-bottom: 16px;">
              <strong>Gunakan URL HTTPS Resmi:</strong><br>
              <a href="https://ip-sentinel.printshare.my.id" style="color: #38bdf8; font-weight: 600; word-break: break-all;">https://ip-sentinel.printshare.my.id</a>
            </div>
            <div style="text-align: right; display: flex; justify-content: flex-end; gap: 8px;">
              <button class="btn btn-secondary" onclick="document.getElementById('voice-perm-modal').style.display='none'">Tutup</button>
              <a href="https://ip-sentinel.printshare.my.id" class="btn btn-primary" style="text-decoration: none;">Buka via HTTPS ↗</a>
            </div>
          </div>
        </div>
      `;
    } else {
      modal.innerHTML = `
        <div class="modal-card" style="max-width: 480px;">
          <div class="modal-header">
            <h2 class="modal-title">🎙️ Akses Mikrofon Diperlukan</h2>
            <button class="modal-close" onclick="document.getElementById('voice-perm-modal').style.display='none'">&times;</button>
          </div>
          <div class="modal-body">
            <p style="margin-bottom: 12px; color: var(--text-muted);">
              Fitur Voice Navigation memerlukan izin mikrofon untuk mendengar perintah navigasi, filter, dan edit data host.
            </p>
            <div style="background: rgba(15, 23, 42, 0.6); padding: 12px; border-radius: 8px; border-left: 4px solid var(--color-orange); margin-bottom: 16px;">
              <strong>Cara Mengaktifkan di Browser:</strong><br>
              <ul style="margin: 8px 0 0 18px; line-height: 1.5; font-size: 0.88rem;">
                <li><strong>PC (Chrome/Edge):</strong> Klik ikon gembok / slider di sebelah kiri URL address bar &gt; setel <em>Microphone</em> ke <strong>Allow (Izinkan)</strong>.</li>
                <li><strong>Android (Chrome):</strong> Tekan tombol titik tiga (⋮) &gt; Setelan Situs &gt; Mikrofon &gt; Izinkan untuk <em>${currentOrigin}</em>.</li>
              </ul>
            </div>
            <div style="text-align: right;">
              <button class="btn btn-primary" onclick="document.getElementById('voice-perm-modal').style.display='none'; window.ipVoiceNav.start();">
                Coba Izinkan Lagi
              </button>
            </div>
          </div>
        </div>
      `;
    }
    document.body.appendChild(modal);
    modal.style.display = 'flex';
  }

  function openVoiceHelpModal() {
    let modal = document.getElementById('voice-help-modal');
    if (modal) {
      modal.style.display = 'flex';
    }
  }

  function closeVoiceHelpModal() {
    let modal = document.getElementById('voice-help-modal');
    if (modal) {
      modal.style.display = 'none';
    }
  }

  function openAddHostModal(prefill = {}) {
    let modal = document.getElementById('add-host-modal');
    if (!modal) return;
    const inpIp = document.getElementById('add-modal-ip');
    const inpUser = document.getElementById('add-modal-user');
    const inpUnit = document.getElementById('add-modal-unit');
    const inpNopc = document.getElementById('add-modal-nopc');
    const feedback = document.getElementById('add-modal-feedback');

    if (inpIp) inpIp.value = prefill.ip || '';
    if (inpUser) inpUser.value = prefill.nama_user || '';
    if (inpUnit) inpUnit.value = prefill.unit_kerja || '';
    if (inpNopc) inpNopc.value = prefill.no_pc || '';
    if (feedback) feedback.style.display = 'none';

    modal.style.display = 'flex';
  }

  function closeAddHostModal() {
    let modal = document.getElementById('add-host-modal');
    if (modal) {
      modal.style.display = 'none';
    }
  }

  // --- Initial DOM Injection & Setup ---
  function injectVoiceElements() {
    // 1. Floating Action Button
    elFabBtn = document.createElement('button');
    elFabBtn.id = 'btn-voice-toggle';
    elFabBtn.className = 'btn-voice-fab';
    elFabBtn.title = 'Voice Navigation (Klik untuk Bicara)';
    elFabBtn.innerHTML = `
      <span class="voice-fab-icon">🎙️</span>
      <span class="voice-fab-label">Voice Control</span>
    `;
    document.body.appendChild(elFabBtn);

    // 2. Floating Voice HUD Bar
    elVoiceHud = document.createElement('div');
    elVoiceHud.id = 'voice-hud';
    elVoiceHud.className = 'voice-hud';
    elVoiceHud.style.display = 'none';
    elVoiceHud.innerHTML = `
      <div class="voice-hud-pulse" id="voice-hud-pulse"></div>
      <div class="voice-hud-content">
        <span class="voice-hud-status" id="voice-hud-status">🎙️ Mendengarkan...</span>
        <span class="voice-hud-text" id="voice-hud-transcript">Katakan: "Cari Kasir", "Buka Matrix", atau "Filter Hijau"...</span>
      </div>
      <div class="voice-hud-actions">
        <button id="voice-hud-help" class="voice-hud-btn" title="Panduan Perintah Suara">❓</button>
        <button id="voice-hud-close" class="voice-hud-btn-close" title="Matikan Suara">✕</button>
      </div>
    `;
    document.body.appendChild(elVoiceHud);

    elHudStatus = document.getElementById('voice-hud-status');
    elHudTranscript = document.getElementById('voice-hud-transcript');
    elHudClose = document.getElementById('voice-hud-close');
    elHudPulse = document.getElementById('voice-hud-pulse');

    // 3. Command Guide Cheat-sheet Modal
    elHelpModal = document.createElement('div');
    elHelpModal.id = 'voice-help-modal';
    elHelpModal.className = 'modal-backdrop';
    elHelpModal.style.display = 'none';
    elHelpModal.innerHTML = `
      <div class="modal-card" style="max-width: 640px;">
        <div class="modal-header">
          <h2 class="modal-title">🎙️ Panduan Perintah Suara (Voice Control)</h2>
          <button class="modal-close" onclick="document.getElementById('voice-help-modal').style.display='none'">&times;</button>
        </div>
        <div class="modal-body" style="max-height: 70vh; overflow-y: auto;">
          <p style="color: var(--text-muted); margin-bottom: 16px;">
            Katakan perintah langsung ke mikrofon peramban (PC atau HP Android):
          </p>
          <div class="voice-help-grid">
            <div class="voice-help-item">
              <strong>📂 Navigasi Tampilan & Tab:</strong>
              <ul>
                <li><code>Buka Matrix</code> / <code>Tampilan Tabel</code></li>
                <li><code>Segment 0</code>, <code>Segment 1</code> ... <code>Segment 7</code></li>
                <li><code>Semua Segment</code></li>
                <li><code>Tutup Modal</code> / <code>Kembali</code></li>
              </ul>
            </div>
            <div class="voice-help-item">
              <strong>🏷️ Filter 4-Warna:</strong>
              <ul>
                <li><code>Filter Online</code> / <code>Tampilkan yang Hijau</code></li>
                <li><code>Filter Offline</code> / <code>Tampilkan yang Orange</code></li>
                <li><code>Filter User Ada</code> / <code>Yang Biru</code></li>
                <li><code>Filter Tidak Diketahui</code> / <code>Yang Merah</code></li>
                <li><code>Semua Status</code> / <code>Reset Filter</code></li>
              </ul>
            </div>
            <div class="voice-help-item">
              <strong>🔍 Pencarian Cepat:</strong>
              <ul>
                <li><code>Cari Kasir Rawat Jalan</code></li>
                <li><code>Cari Poli Gigi</code> / <code>Cari SW Cisco</code></li>
                <li><code>Cari 192.168.1.50</code> / <code>Cari 1.50</code></li>
                <li><code>Bersihkan Pencarian</code> / <code>Hapus Cari</code></li>
              </ul>
            </div>
            <div class="voice-help-item">
              <strong>✏️ Edit & Diagnostik:</strong>
              <ul>
                <li><code>Pilih IP 1.25</code> / <code>Detail Host 192.168.1.25</code></li>
                <li><code>Ubah Nama PC Apotek 1</code></li>
                <li><code>Ubah Unit Farmasi</code></li>
                <li><code>Simpan Data</code> / <code>Simpan Perubahan</code></li>
                <li><code>Tes Ping Sekarang</code></li>
              </ul>
            </div>
            <div class="voice-help-item" style="grid-column: span 2;">
              <strong>➕ Tambah Host / Scanner:</strong>
              <ul>
                <li><code>Buka Tambah IP</code> / <code>Tambah IP 192.168.2.100 nama Server Backup unit SIMRS</code></li>
                <li><code>Jeda Scan</code> / <code>Lanjut Scan</code> / <code>Scan Sekarang</code></li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(elHelpModal);

    // 4. Add Host / Reservation Modal
    elAddHostModal = document.createElement('div');
    elAddHostModal.id = 'add-host-modal';
    elAddHostModal.className = 'modal-backdrop';
    elAddHostModal.style.display = 'none';
    elAddHostModal.innerHTML = `
      <div class="modal-card" style="max-width: 520px;">
        <div class="modal-header">
          <h2 class="modal-title">➕ Tambah / Reservasi Data IP Host</h2>
          <button class="modal-close" id="add-modal-close-btn">&times;</button>
        </div>
        <div class="modal-body">
          <div id="add-modal-feedback" class="ping-feedback-banner" style="display: none; margin-bottom: 12px;"></div>
          <div class="edit-form-grid" style="grid-template-columns: 1fr;">
            <div class="form-field">
              <label class="form-label">Alamat IPv4 Host *</label>
              <input type="text" id="add-modal-ip" class="edit-input" placeholder="Contoh: 192.168.1.250">
            </div>
            <div class="form-field">
              <label class="form-label">Nama Perangkat / User</label>
              <input type="text" id="add-modal-user" class="edit-input" placeholder="Misal: PC Kasir 4 / SW Access Lantai 2">
            </div>
            <div class="form-field">
              <label class="form-label">Unit Kerja / Ruangan</label>
              <input type="text" id="add-modal-unit" class="edit-input" placeholder="Misal: Instalasi Radiologi / IGD">
            </div>
            <div class="form-field">
              <label class="form-label">Nomor PC (Opsional)</label>
              <input type="number" id="add-modal-nopc" class="edit-input" placeholder="Nomor urut PC">
            </div>
          </div>
          <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px;">
            <button id="add-modal-cancel" class="btn btn-outline btn-sm">Batal</button>
            <button id="add-modal-save" class="btn btn-primary btn-sm">💾 Simpan Host</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(elAddHostModal);

    // Event Bindings
    elFabBtn.addEventListener('click', toggleListening);
    elHudClose.addEventListener('click', stopListening);
    document.getElementById('voice-hud-help').addEventListener('click', openVoiceHelpModal);
    document.getElementById('add-modal-close-btn').addEventListener('click', closeAddHostModal);
    document.getElementById('add-modal-cancel').addEventListener('click', closeAddHostModal);

    const btnVoiceHeader = document.getElementById('btn-voice-header');
    if (btnVoiceHeader) {
      btnVoiceHeader.addEventListener('click', toggleListening);
    }

    const btnAddHost = document.getElementById('btn-add-host');
    if (btnAddHost) {
      btnAddHost.addEventListener('click', () => openAddHostModal());
    }

    // Save Host Submission
    document.getElementById('add-modal-save').addEventListener('click', async () => {
      const ip = document.getElementById('add-modal-ip').value.trim();
      const user = document.getElementById('add-modal-user').value.trim();
      const unit = document.getElementById('add-modal-unit').value.trim();
      const nopc = document.getElementById('add-modal-nopc').value.trim();
      const feedback = document.getElementById('add-modal-feedback');

      if (!ip) {
        feedback.style.display = 'block';
        feedback.className = 'ping-feedback-banner failure';
        feedback.textContent = 'Alamat IP wajib diisi!';
        return;
      }

      try {
        const res = await fetch('/api/hosts/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip, nama_user: user, unit_kerja: unit, no_pc: nopc })
        });
        const data = await res.json();
        if (data.ok) {
          playChime('success');
          feedback.style.display = 'block';
          feedback.className = 'ping-feedback-banner success';
          feedback.textContent = `✅ IP ${ip} berhasil disimpan & didaftarkan!`;
          setTimeout(() => {
            closeAddHostModal();
            if (window.ipSentinel) window.ipSentinel.openHostModal(ip);
          }, 1200);
        } else {
          playChime('error');
          feedback.style.display = 'block';
          feedback.className = 'ping-feedback-banner failure';
          feedback.textContent = data.error || 'Gagal menyimpan host';
        }
      } catch (err) {
        playChime('error');
        feedback.style.display = 'block';
        feedback.className = 'ping-feedback-banner failure';
        feedback.textContent = 'Terjadi kesalahan jaringan: ' + err.message;
      }
    });

    // Mobile screen visibility change handling
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && isListening) {
        // Pause gently if tab backgrounded
      } else if (!document.hidden && shouldRestart && !isListening) {
        startListeningWithPermission();
      }
    });
  }

  // Auto-init on page load (handles both pre- and post-DOMContentLoaded execution)
  function bootVoiceSystem() {
    if (document.getElementById('btn-voice-toggle')) return;
    injectVoiceElements();
    initRecognition();

    if (localStorage.getItem('sentinel_mic_granted') === '1') {
      console.log('[VoiceNav] Voice Navigation ready to activate on click');
    }
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootVoiceSystem);
  } else {
    bootVoiceSystem();
  }

  // Global API exposure
  window.ipVoiceNav = {
    start: startListeningWithPermission,
    stop: stopListening,
    toggle: toggleListening,
    execute: executeVoiceCommand,
    openAddModal: openAddHostModal,
    openHelpModal: openVoiceHelpModal
  };

})();
