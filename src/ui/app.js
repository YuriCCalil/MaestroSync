const state = {
  serverInstanceId: null,
  files: [],
  masterId: null,
  mode: 'stacked',
  syncResult: null,
  zoom: 1.0,
  isSyncing: false,
  syncStartTime: 0,
  elapsedTimerHandle: null,
  stepFeed: []
};

const el = {
  resolveBadge: document.getElementById('resolveBadge'),
  resolveBadgeText: document.getElementById('resolveBadgeText'),
  btnInstallResolve: document.getElementById('btnInstallResolve'),
  btnDropPad: document.getElementById('btnDropPad'),
  btnAddFiles: document.getElementById('btnAddFiles'),
  btnAddFolder: document.getElementById('btnAddFolder'),
  btnClearFiles: document.getElementById('btnClearFiles'),
  dropZone: document.getElementById('dropZone'),
  fileList: document.getElementById('fileList'),
  inputTimelineName: document.getElementById('inputTimelineName'),
  modeSegmented: document.getElementById('modeSegmented'),
  chkReactSegments: document.getElementById('chkReactSegments'),
  chkMuteScratch: document.getElementById('chkMuteScratch'),
  chkPackMobile: document.getElementById('chkPackMobile'),
  chkAutoCutMobile: document.getElementById('chkAutoCutMobile'),
  numMaxPause: document.getElementById('numMaxPause'),
  numMinShot: document.getElementById('numMinShot'),
  selCutSensitivity: document.getElementById('selCutSensitivity'),
  chkStabilizeMobile: document.getElementById('chkStabilizeMobile'),
  chkStabilizeKeptOnly: document.getElementById('chkStabilizeKeptOnly'),
  selStabilizePreset: document.getElementById('selStabilizePreset'),
  btnSync: document.getElementById('btnSync'),
  btnSyncSpinner: document.getElementById('btnSyncSpinner'),
  btnSyncText: document.getElementById('btnSyncText'),
  btnCancelSync: document.getElementById('btnCancelSync'),
  syncMetaPill: document.getElementById('syncMetaPill'),
  heartbeatText: document.getElementById('heartbeatText'),
  elapsedTimer: document.getElementById('elapsedTimer'),
  activityPanel: document.getElementById('activityPanel'),
  eqBars: document.getElementById('eqBars'),
  stageBadge: document.getElementById('stageBadge'),
  progressFill: document.getElementById('progressFill'),
  progressLabel: document.getElementById('progressLabel'),
  progressPct: document.getElementById('progressPct'),
  stepFeed: document.getElementById('stepFeed'),
  timelineCanvas: document.getElementById('timelineCanvas'),
  placementDetails: document.getElementById('placementDetails'),
  exportCard: document.getElementById('exportCard'),
  exportPathText: document.getElementById('exportPathText'),
  btnReExport: document.getElementById('btnReExport'),
  btnCopyPath: document.getElementById('btnCopyPath'),
  btnReveal: document.getElementById('btnReveal'),
  btnZoomOut: document.getElementById('btnZoomOut'),
  btnZoomIn: document.getElementById('btnZoomIn'),
  zoomLabel: document.getElementById('zoomLabel'),
  toast: document.getElementById('toast')
};

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.toast.classList.add('hidden'), 3200);
}

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function fmtSec(sec) {
  const s = Math.max(0, sec || 0);
  const mins = Math.floor(s / 60);
  const rem = (s % 60).toFixed(2).padStart(5, '0');
  return mins > 0 ? `${mins}:${rem}` : `${rem}s`;
}

function buildExportAudioSelect(f, { compact = false } = {}) {
  const expSel = document.createElement('select');
  if (compact) expSel.style.cssText = 'font-size:11px;padding:2px 6px;margin-top:4px;';

  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = `Keep All Tracks (${f.audioTrackCount} separate lanes)`;
  if ((f.exportAudioTrack || 'all') === 'all') allOpt.selected = true;
  expSel.appendChild(allOpt);

  for (const st of f.audioStreams) {
    const opt = document.createElement('option');
    opt.value = String(st.audioIndex);
    opt.textContent = `Keep Only Track ${st.audioIndex + 1} (${st.title || st.codec || `${st.channels}ch`})`;
    if (String(f.exportAudioTrack) === String(st.audioIndex)) opt.selected = true;
    expSel.appendChild(opt);
  }

  expSel.onchange = async () => {
    const val = expSel.value;
    f.exportAudioTrack = val;
    const staged = state.files.find((sf) => sf.id === f.id);
    if (staged) staged.exportAudioTrack = val;
    const resTrack = state.syncResult?.tracks?.find((rt) => rt.id === f.id);
    if (resTrack) resTrack.exportAudioTrack = val;

    await api('/api/update-file', 'POST', { id: f.id, exportAudioTrack: val }).catch(() => {});
    if (resTrack) {
      await reExportCurrent();
      renderFiles();
      renderPlacements();
    }
  };
  return expSel;
}

function renderFiles() {
  el.fileList.innerHTML = '';
  el.btnSync.disabled = state.files.length < 2;

  if (state.files.length === 0) {
    el.fileList.innerHTML = '<div style="color:#777a8c;text-align:center;padding:12px;">No files loaded yet. Add 2 or more video/audio files.</div>';
    return;
  }

  for (const f of state.files) {
    const isMaster = state.masterId === f.id || (!state.masterId && f.role === 'master');
    const card = document.createElement('div');
    card.className = `file-card${isMaster ? ' is-master' : ''}`;

    const top = document.createElement('div');
    top.className = 'file-top';

    const nameEl = document.createElement('div');
    nameEl.className = 'file-name';
    nameEl.title = f.filePath;
    nameEl.textContent = `${f.hasVideo ? '🎬' : '🔊'} ${f.fileName}`;

    const rmBtn = document.createElement('button');
    rmBtn.className = 'btn btn-ghost btn-xs';
    rmBtn.textContent = '✕';
    rmBtn.onclick = async () => {
      const res = await api('/api/remove-file', 'POST', { id: f.id });
      state.files = res.files;
      if (state.masterId === f.id) state.masterId = null;
      renderFiles();
    };

    top.append(nameEl, rmBtn);

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    const specs = [
      fmtSec(f.durationSec),
      f.hasVideo ? `${f.width}x${f.height} @ ${Number(f.fps).toFixed(2)}fps` : 'Audio Only',
      f.hasAudio ? `${Math.round((f.sampleRate || 48000) / 1000)}kHz` : 'No Audio'
    ];
    if ((f.audioTrackCount || 0) > 1) specs.push(`${f.audioTrackCount} Audio Tracks`);
    if (f.timecode) specs.push(`TC ${f.timecode}`);
    if (f.isVfr) specs.push('VFR');
    meta.textContent = specs.join(' • ');

    if (f.hasVideo && f.role === 'audio') {
      const audioOnlyPill = document.createElement('span');
      audioOnlyPill.className = 'audio-only-pill';
      audioOnlyPill.textContent = 'Audio-only (ignores black video)';
      meta.appendChild(audioOnlyPill);
    }

    const controls = document.createElement('div');
    controls.className = 'file-controls';

    const roleSelect = document.createElement('select');
    const roles = [
      ['master', 'Master Anchor'],
      ['static', 'Static Camera'],
      ['screen', 'Screen / React Capture'],
      ['mobile', 'Mobile Camera'],
      ['audio', 'Captured Audio (Mic/Mix)'],
      ['react-source', 'React Source (Multi-Segment)']
    ];
    for (const [val, label] of roles) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (f.role === val) opt.selected = true;
      roleSelect.appendChild(opt);
    }
    roleSelect.onchange = async () => {
      f.role = roleSelect.value;
      await api('/api/update-file', 'POST', { id: f.id, role: f.role });
      if (f.role === 'master') state.masterId = f.id;
      renderFiles();
    };

    const masterLabel = document.createElement('label');
    masterLabel.style.cssText = 'display:flex;align-items:center;gap:4px;font-size:11px;color:#989bad;cursor:pointer;';
    const masterRadio = document.createElement('input');
    masterRadio.type = 'radio';
    masterRadio.name = 'masterAnchor';
    masterRadio.checked = isMaster;
    masterRadio.onchange = () => {
      state.masterId = f.id;
      renderFiles();
    };
    masterLabel.append(masterRadio, document.createTextNode('Master'));

    controls.append(roleSelect, masterLabel);
    card.append(top, meta, controls);

    if ((f.audioTrackCount || 0) > 1 && Array.isArray(f.audioStreams)) {
      const trackRow = document.createElement('div');
      trackRow.className = 'file-track-row';
      const lbl = document.createElement('span');
      lbl.textContent = 'Sync Track:';
      const trackSel = document.createElement('select');

      const mixOpt = document.createElement('option');
      mixOpt.value = 'mix';
      mixOpt.textContent = `Auto-Mix All (${f.audioTrackCount} tracks)`;
      if ((f.syncAudioTrack || 'mix') === 'mix') mixOpt.selected = true;
      trackSel.appendChild(mixOpt);

      for (const st of f.audioStreams) {
        const opt = document.createElement('option');
        opt.value = String(st.audioIndex);
        opt.textContent = `Track ${st.audioIndex + 1} (${st.title || st.codec || `${st.channels}ch`})`;
        if (String(f.syncAudioTrack) === String(st.audioIndex)) opt.selected = true;
        trackSel.appendChild(opt);
      }

      trackSel.onchange = async () => {
        f.syncAudioTrack = trackSel.value;
        await api('/api/update-file', 'POST', { id: f.id, syncAudioTrack: f.syncAudioTrack });
      };

      trackRow.append(lbl, trackSel);
      card.appendChild(trackRow);

      const exportRow = document.createElement('div');
      exportRow.className = 'file-track-row';
      const expLbl = document.createElement('span');
      expLbl.textContent = 'Export:';
      exportRow.append(expLbl, buildExportAudioSelect(f));
      card.appendChild(exportRow);
    }

    el.fileList.appendChild(card);
  }
}

function renderTimelineCanvas() {
  const canvas = el.timelineCanvas;
  const ctx = canvas.getContext('2d');
  const res = state.syncResult;

  const baseWidth = Math.max(840, canvas.parentElement.clientWidth || 840);
  const drawWidth = Math.round(baseWidth * state.zoom);
  const trackMap = new Map((res?.tracks || []).map((t) => [t.id, t]));
  const placements = res?.placements || [];

  // Group lanes in display order: highest V-lane down to V1, then A1 down
  const lanes = [...new Set(placements.map((p) => p.lane))].sort((a, b) => {
    if (a > 0 && b > 0) return b - a;
    if (a < 0 && b < 0) return b - a;
    return a > 0 ? -1 : 1;
  });

  const laneH = 42;
  const topPad = 26;
  const height = Math.max(240, topPad + lanes.length * laneH + 18);
  canvas.width = drawWidth;
  canvas.height = height;
  canvas.style.width = `${drawWidth}px`;
  canvas.style.height = `${height}px`;

  ctx.fillStyle = '#101015';
  ctx.fillRect(0, 0, drawWidth, height);

  if (!res || placements.length === 0) {
    ctx.fillStyle = '#6f7285';
    ctx.font = '13px Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Add files and click "Analyze & Sync Audio" to preview aligned tracks and waveforms.', drawWidth / 2, height / 2);
    return;
  }

  const totalDur = Math.max(1, res.totalDurationSec || 1);
  const leftMargin = 62;
  const plotW = drawWidth - leftMargin - 16;
  const pxPerSec = plotW / totalDur;

  // Time ruler
  ctx.strokeStyle = '#262632';
  ctx.fillStyle = '#7f8398';
  ctx.font = '10px Consolas, monospace';
  ctx.textAlign = 'left';

  const stepSec = totalDur > 120 ? 15 : totalDur > 40 ? 5 : 2;
  for (let s = 0; s <= totalDur; s += stepSec) {
    const x = leftMargin + s * pxPerSec;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.fillText(fmtSec(s), x + 3, 14);
  }

  // Draw lanes
  lanes.forEach((lane, rowIdx) => {
    const y = topPad + rowIdx * laneH;
    ctx.fillStyle = rowIdx % 2 === 0 ? '#15151c' : '#121218';
    ctx.fillRect(0, y, drawWidth, laneH - 2);

    ctx.fillStyle = lane > 0 ? '#38bdf8' : '#34d399';
    ctx.font = 'bold 11px Consolas, monospace';
    ctx.fillText(lane > 0 ? `V${lane}` : `A${Math.abs(lane)}`, 12, y + 24);

    const laneClips = placements.filter((p) => p.lane === lane);
    for (const p of laneClips) {
      const nudgeSec = (Number(p.manualNudgeMs) || 0) / 1000;
      const startSec = Math.max(0, p.timelineStartSec + nudgeSec);
      const x = leftMargin + startSec * pxPerSec;
      const w = Math.max(6, p.durationSec * pxPerSec);

      const color = p.isAnchor
        ? '#f59e0b'
        : p.role === 'react-source'
          ? '#a78bfa'
          : p.hasVideo
            ? '#38bdf8'
            : '#34d399';

      ctx.fillStyle = `${color}28`;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.fillRect(x, y + 4, w, laneH - 10);
      ctx.strokeRect(x, y + 4, w, laneH - 10);

      // Draw waveform peaks inside the clip rectangle
      const tr = trackMap.get(p.trackId);
      if (tr && Array.isArray(tr.peaks) && tr.peaks.length > 0 && tr.durationSec > 0) {
        const startRatio = Math.max(0, Math.min(1, p.sourceInSec / tr.durationSec));
        const endRatio = Math.max(startRatio, Math.min(1, p.sourceOutSec / tr.durationSec));
        const binStart = Math.floor(startRatio * tr.peaks.length);
        const binEnd = Math.max(binStart + 1, Math.ceil(endRatio * tr.peaks.length));
        const midY = y + 4 + (laneH - 10) / 2;
        const maxAmp = (laneH - 14) / 2;

        ctx.fillStyle = `${color}bb`;
        const numCols = Math.max(1, Math.floor(w));
        for (let col = 0; col < numCols; col++) {
          const b = binStart + Math.floor((col / numCols) * (binEnd - binStart));
          const amp = (tr.peaks[Math.min(tr.peaks.length - 1, b)] || 0) * maxAmp;
          ctx.fillRect(x + col, midY - amp, 1, Math.max(1, amp * 2));
        }
      }

      // Overlay Smart Mobile Cut Director regions (keep / paused / floor-or-blur)
      if (el.chkAutoCutMobile?.checked && tr?.mobileCuts?.segments?.length > 0 && p.hasVideo && p.role !== 'audio') {
        for (const seg of tr.mobileCuts.segments) {
          const segIn = Math.max(p.sourceInSec, seg.startSec);
          const segOut = Math.min(p.sourceOutSec, seg.endSec);
          if (segOut <= segIn) continue;
          const sx = leftMargin + (startSec + (segIn - p.sourceInSec)) * pxPerSec;
          const sw = Math.max(2, (segOut - segIn) * pxPerSec);
          const effStatus = seg.userOverride ?? seg.status;
          if (effStatus === 'keep') {
            ctx.fillStyle = 'rgba(52, 211, 153, 0.25)';
            ctx.fillRect(sx, y + laneH - 11, sw, 5);
          } else {
            ctx.fillStyle = seg.reason === 'paused_too_long'
              ? 'rgba(245, 158, 11, 0.24)'
              : 'rgba(248, 113, 113, 0.28)';
            ctx.fillRect(sx, y + 4, sw, laneH - 10);
          }
        }
      }

      ctx.fillStyle = '#eef0f6';
      ctx.font = '10.5px Segoe UI, sans-serif';
      const label = p.totalSegments > 1
        ? `${p.fileName} [${p.segmentIndex}/${p.totalSegments}]`
        : p.fileName;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 3, y + 4, Math.max(0, w - 6), laneH - 10);
      ctx.clip();
      ctx.fillText(label, x + 5, y + 16);
      ctx.restore();
    }
  });
}

function renderPlacements() {
  const res = state.syncResult;
  el.placementDetails.innerHTML = '';
  if (!res) return;

  const trackMap = new Map((res.tracks || []).map((t) => [t.id, t]));

  for (const p of res.placements) {
    const row = document.createElement('div');
    row.className = 'placement-row';

    const tr = trackMap.get(p.trackId);
    const totalStreams = tr?.audioTrackCount || tr?.audioStreams?.length || 0;
    const expChoice = tr?.exportAudioTrack || 'all';
    const splitBadge = totalStreams > 1
      ? (expChoice === 'all'
          ? ` <span class="badge badge-ok">Exporting all ${totalStreams} tracks</span>`
          : ` <span class="badge badge-warn">Exporting Track ${Number(expChoice) + 1} only</span>`)
      : '';

    const confPct = Math.round((p.confidence || 0) * 100);
    const badgeClass = confPct >= 70 ? 'badge-ok' : 'badge-warn';
    const laneTag = p.lane > 0 ? `V${p.lane}` : `A${Math.abs(p.lane)}`;
    const segTag = p.totalSegments > 1 ? ` [Seg ${p.segmentIndex}/${p.totalSegments}]` : '';
    const nudgeTxt = p.manualNudgeMs ? ` (${p.manualNudgeMs > 0 ? '+' : ''}${p.manualNudgeMs}ms)` : '';
    const driftTxt = p.driftMs ? ` • drift ${p.driftMs > 0 ? '+' : ''}${p.driftMs}ms` : '';

    const left = document.createElement('div');
    left.innerHTML = `
      <strong>${laneTag}</strong> &bull; ${escapeHtml(p.fileName)}${segTag}
      <span class="badge ${badgeClass}">${confPct}%</span>${splitBadge}
      <div style="color:#989bad;font-size:11px;">
        Start: ${fmtSec(Math.max(0, p.timelineStartSec + (p.manualNudgeMs || 0) / 1000))}${nudgeTxt} &bull;
        In: ${fmtSec(p.sourceInSec)} &rarr; Out: ${fmtSec(p.sourceOutSec)} &bull;
        ${escapeHtml(p.method)}${driftTxt}
      </div>
    `;
    if (tr && totalStreams > 1 && Array.isArray(tr.audioStreams)) {
      const expWrap = document.createElement('div');
      expWrap.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:4px;font-size:11px;color:#989bad;';
      expWrap.appendChild(document.createTextNode('Keep Audio:'));
      expWrap.appendChild(buildExportAudioSelect(tr, { compact: true }));
      left.appendChild(expWrap);
    }

    if (tr?.stabilizedSegments?.length > 0 || tr?.stabilizedFilePath) {
      const stabPill = document.createElement('span');
      stabPill.className = 'badge badge-ok';
      stabPill.style.marginLeft = '6px';
      stabPill.textContent = tr?.stabilizedSegments?.length > 0
        ? `Stabilized ${tr.stabilizedSegments.length} cuts (${tr.stabilizedEncoder || 'GPU'})`
        : `Stabilized (${tr.stabilizedEncoder || 'GPU'})`;
      left.querySelector('strong')?.after(stabPill);
    }

    if (tr?.mobileCuts?.segments?.length > 0 && p.hasVideo && p.role !== 'audio') {
      const sum = tr.mobileCuts.summary;
      const sumDiv = document.createElement('div');
      sumDiv.style.cssText = 'color:#7dd3fc;font-size:11px;margin-top:4px;';
      sumDiv.textContent = `Smart Cut Director: keeping ${sum.keptCount} shot(s) (${fmtSec(sum.keptSec)}) • skipped ${sum.pausedCount} long pause(s), ${sum.badCount} floor/blur shot(s) — click any chip to toggle:`;
      left.appendChild(sumDiv);

      const chips = document.createElement('div');
      chips.className = 'cut-chips';
      for (const seg of tr.mobileCuts.segments) {
        const effStatus = seg.userOverride ?? seg.status;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `cut-chip ${effStatus === 'keep' ? 'keep' : (seg.reason === 'paused_too_long' ? 'skip-paused' : 'skip-bad')}`;
        chip.title = 'Click to toggle Keep / Skip';
        chip.textContent = `${effStatus === 'keep' ? '✓ KEEP' : '✕ SKIP'} ${fmtSec(seg.startSec)}–${fmtSec(seg.endSec)} (${seg.label})`;
        chip.onclick = async () => {
          seg.userOverride = effStatus === 'keep' ? 'skip' : 'keep';
          const kept = tr.mobileCuts.segments.filter((s) => (s.userOverride ?? s.status) === 'keep');
          tr.mobileCuts.summary.keptCount = kept.length;
          tr.mobileCuts.summary.keptSec = Number(kept.reduce((a, b) => a + b.durationSec, 0).toFixed(2));
          renderTimelineCanvas();
          renderPlacements();
          await reExportCurrent();
        };
        chips.appendChild(chip);
      }
      left.appendChild(chips);
    }

    const nudgeGroup = document.createElement('div');
    nudgeGroup.className = 'nudge-group';
    for (const delta of [-10, -1, 1, 10]) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-ghost btn-xs';
      btn.textContent = `${delta > 0 ? '+' : ''}${delta}ms`;
      btn.onclick = () => {
        p.manualNudgeMs = (p.manualNudgeMs || 0) + delta;
        renderTimelineCanvas();
        renderPlacements();
      };
      nudgeGroup.appendChild(btn);
    }

    row.append(left, nudgeGroup);
    el.placementDetails.appendChild(row);
  }

  for (const u of res.unsynced || []) {
    const row = document.createElement('div');
    row.className = 'placement-row unsynced';
    row.innerHTML = `
      <div>
        <strong>UNSYNCED</strong> &bull; ${escapeHtml(u.fileName)}
        <span class="badge badge-bad">0%</span>
        <div style="color:#fca5a5;font-size:11px;">${escapeHtml(u.reason)}</div>
      </div>
    `;
    el.placementDetails.appendChild(row);
  }

  if (res.fcpxmlPath) {
    el.exportCard.classList.remove('hidden');
    el.exportPathText.textContent = res.fcpxmlPath;
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getMobileDirectorOptions() {
  return {
    maxPauseSec: Number(el.numMaxPause?.value) || 4.0,
    minShotSec: Number(el.numMinShot?.value) || 2.5,
    excludeBadShots: true,
    sensitivity: el.selCutSensitivity?.value || 'normal'
  };
}

async function reExportCurrent({ recomputeCuts = false } = {}) {
  if (!state.syncResult) return;
  try {
    const data = await api('/api/export', 'POST', {
      timelineName: el.inputTimelineName.value.trim() || state.syncResult.timelineName,
      mode: state.mode,
      muteScratchAudio: el.chkMuteScratch.checked,
      autoCutMobile: el.chkAutoCutMobile?.checked !== false,
      useStabilizedMobile: el.chkStabilizeMobile?.checked !== false,
      recomputeCuts,
      mobileDirector: getMobileDirectorOptions(),
      tracks: state.syncResult.tracks,
      placements: state.syncResult.placements,
      anchorId: state.syncResult.anchorId
    });
    if (data.tracks) state.syncResult.tracks = data.tracks;
    state.syncResult.fcpxmlPath = data.fcpxmlPath;
    el.exportCard.classList.remove('hidden');
    el.exportPathText.textContent = data.fcpxmlPath;
    renderTimelineCanvas();
    renderPlacements();
    showToast(`Exported ${state.mode.toUpperCase()} FCPXML 1.10`);
  } catch (err) {
    showToast(`Export error: ${err.message}`);
  }
}

const STAGE_LABELS = {
  decode: 'DECODING AUDIO',
  fingerprint: 'FINGERPRINTING',
  graph: 'SOLVING GRAPH',
  match: 'MATCHING AUDIO',
  segments: 'SEGMENT SCAN',
  director: 'MOBILE DIRECTOR',
  stabilize: 'STABILIZING VIDEO',
  export: 'EXPORTING FCPXML',
  complete: 'COMPLETE',
  done: 'COMPLETE'
};

function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function startLiveSyncUi(initialElapsedMs = 0) {
  state.isSyncing = true;
  state.syncStartTime = Date.now() - initialElapsedMs;
  state.stepFeed = [];
  el.btnSync.disabled = true;
  el.btnSyncSpinner.classList.remove('hidden');
  el.btnSyncText.textContent = 'Syncing...';
  el.btnCancelSync.classList.remove('hidden');
  el.syncMetaPill.classList.remove('hidden');
  el.activityPanel.classList.remove('hidden', 'is-done');
  el.eqBars.classList.remove('paused');
  el.progressFill.classList.add('active');
  el.heartbeatText.textContent = 'Engine active';
  el.elapsedTimer.textContent = fmtElapsed(initialElapsedMs);

  clearInterval(state.elapsedTimerHandle);
  state.elapsedTimerHandle = setInterval(() => {
    if (!state.isSyncing) return;
    el.elapsedTimer.textContent = fmtElapsed(Date.now() - state.syncStartTime);
  }, 250);
}

function stopLiveSyncUi(finalState = 'done') {
  state.isSyncing = false;
  clearInterval(state.elapsedTimerHandle);
  el.btnSync.disabled = state.files.length < 2;
  el.btnSyncSpinner.classList.add('hidden');
  el.btnSyncText.textContent = 'Analyze & Sync Audio';
  el.btnCancelSync.classList.add('hidden');
  el.eqBars.classList.add('paused');
  el.progressFill.classList.remove('active');

  if (finalState === 'done') {
    el.activityPanel.classList.add('is-done');
    el.stageBadge.textContent = 'COMPLETE';
    el.progressFill.style.width = '100%';
    el.progressPct.textContent = '100%';
    el.heartbeatText.textContent = 'Finished';
    for (const item of state.stepFeed) item.done = true;
    renderStepFeed();
  } else if (finalState === 'cancelled') {
    el.syncMetaPill.classList.add('hidden');
    el.stageBadge.textContent = 'CANCELLED';
    el.progressLabel.textContent = 'Sync cancelled.';
  } else {
    el.syncMetaPill.classList.add('hidden');
    el.stageBadge.textContent = 'ERROR';
  }
}

function pushProgressEvent(p) {
  if (!state.isSyncing) {
    startLiveSyncUi(p.elapsedMs || 0);
  }
  const pct = Math.max(0, Math.min(100, Math.round((p.progress || 0) * 100)));
  const stageKey = p.stage || 'decode';
  el.stageBadge.textContent = STAGE_LABELS[stageKey] || stageKey.toUpperCase();
  el.progressFill.style.width = `${pct}%`;
  el.progressPct.textContent = `${pct}%`;
  el.progressLabel.textContent = p.message || 'Working...';

  // Keep a concise milestone feed without spamming identical lines
  const stepKey = `${stageKey}|${p.fileName || ''}|${p.subStage || ''}`;
  const last = state.stepFeed[state.stepFeed.length - 1];
  const elapsedTxt = fmtElapsed(Date.now() - state.syncStartTime);
  if (last && last.key === stepKey) {
    last.message = p.message || last.message;
    last.time = elapsedTxt;
  } else {
    if (last) last.done = true;
    state.stepFeed.push({
      key: stepKey,
      message: p.message || 'Working...',
      done: stageKey === 'complete',
      time: elapsedTxt
    });
    if (state.stepFeed.length > 6) state.stepFeed.shift();
  }
  renderStepFeed();
}

function renderStepFeed() {
  el.stepFeed.innerHTML = '';
  for (const item of state.stepFeed) {
    const row = document.createElement('div');
    row.className = `step-item ${item.done ? 'done' : 'active'}`;
    row.innerHTML = `
      <span class="step-icon">${item.done ? '&#10003;' : '&#8635;'}</span>
      <span>${escapeHtml(item.message)}</span>
      <span class="step-time">${escapeHtml(item.time)}</span>
    `;
    el.stepFeed.appendChild(row);
  }
}

async function init() {
  const status = await api('/api/status');
  state.serverInstanceId = status.serverInstanceId;
  state.files = status.stagedFiles || [];
  if (status.lastSyncResult) {
    state.syncResult = status.lastSyncResult;
    state.mode = status.lastSyncResult.mode || 'stacked';
  }

  if (status.resolveScriptInstalled) {
    el.resolveBadge.className = 'status-pill ok';
    el.resolveBadgeText.textContent = 'Resolve Script Installed';
  } else {
    el.resolveBadge.className = 'status-pill warn';
    el.resolveBadgeText.textContent = 'Resolve Script Not Installed';
  }

  if (!status.ffmpegOk) {
    showToast('Warning: ffmpeg was not detected on PATH');
  }

  renderFiles();
  renderTimelineCanvas();
  renderPlacements();

  if (status.syncInFlight) {
    startLiveSyncUi(status.activeSyncElapsedMs || 0);
    if (status.activeLastProgress) pushProgressEvent(status.activeLastProgress);
  }

  const evSource = new EventSource('/api/events');
  evSource.addEventListener('hello', (e) => {
    const data = JSON.parse(e.data);
    if (state.serverInstanceId && data.serverInstanceId !== state.serverInstanceId) {
      location.reload();
    }
  });
  evSource.addEventListener('files-updated', (e) => {
    const data = JSON.parse(e.data);
    state.files = data.files || [];
    renderFiles();
  });
  evSource.addEventListener('sync-progress', (e) => {
    const p = JSON.parse(e.data);
    pushProgressEvent(p);
  });
  evSource.addEventListener('sync-heartbeat', (e) => {
    const hb = JSON.parse(e.data);
    if (!state.isSyncing) startLiveSyncUi(hb.elapsedMs || 0);
    el.heartbeatText.textContent = 'Engine active';
    el.elapsedTimer.textContent = fmtElapsed(hb.elapsedMs || (Date.now() - state.syncStartTime));
  });
  evSource.addEventListener('sync-complete', (e) => {
    state.syncResult = JSON.parse(e.data);
    stopLiveSyncUi('done');
    renderTimelineCanvas();
    renderPlacements();
  });
  evSource.addEventListener('sync-cancelled', () => {
    stopLiveSyncUi('cancelled');
    showToast('Sync cancelled');
  });
  evSource.addEventListener('sync-error', (e) => {
    const err = JSON.parse(e.data);
    stopLiveSyncUi('error');
    el.progressLabel.textContent = err.error || 'Sync failed';
  });
}

// Event bindings
el.btnAddFiles.onclick = async () => {
  try {
    const data = await api('/api/pick-files', 'POST');
    state.files = data.files;
    renderFiles();
  } catch (err) {
    showToast(err.message);
  }
};

el.btnAddFolder.onclick = async () => {
  try {
    const data = await api('/api/pick-folder', 'POST');
    state.files = data.files;
    renderFiles();
  } catch (err) {
    showToast(err.message);
  }
};

el.btnClearFiles.onclick = async () => {
  const data = await api('/api/remove-file', 'POST', { clearAll: true });
  state.files = data.files;
  state.masterId = null;
  renderFiles();
};

el.btnDropPad.onclick = async () => {
  await api('/api/launch-drop-pad', 'POST');
  showToast('Opened always-on-top Native Drop Pad');
};

el.btnInstallResolve.onclick = async () => {
  const res = await api('/api/install-resolve-script', 'POST');
  if (res.resolveScriptInstalled) {
    el.resolveBadge.className = 'status-pill ok';
    el.resolveBadgeText.textContent = 'Resolve Script Installed';
    showToast('Installed MaestroSync.lua to DaVinci Resolve Utility Scripts');
  }
};

for (const btn of el.modeSegmented.querySelectorAll('.seg-btn')) {
  btn.onclick = async () => {
    for (const b of el.modeSegmented.querySelectorAll('.seg-btn')) b.classList.remove('active');
    btn.classList.add('active');
    state.mode = btn.dataset.mode;
    if (state.syncResult) {
      await reExportCurrent();
    }
  };
}

el.chkMuteScratch.onchange = () => {
  if (state.syncResult) reExportCurrent();
};

for (const ctrl of [el.chkAutoCutMobile, el.numMaxPause, el.numMinShot, el.selCutSensitivity]) {
  if (ctrl) {
    ctrl.onchange = () => {
      if (state.syncResult) reExportCurrent({ recomputeCuts: true });
    };
  }
}

el.btnSync.onclick = async () => {
  if (state.files.length < 2 || state.isSyncing) return;
  startLiveSyncUi(0);
  pushProgressEvent({
    stage: 'decode',
    subStage: 'init',
    message: 'Starting audio sync engine...',
    progress: 0.02
  });

  try {
    const data = await api('/api/sync', 'POST', {
      timelineName: el.inputTimelineName.value.trim() || undefined,
      mode: state.mode,
      masterId: state.masterId,
      muteScratchAudio: el.chkMuteScratch.checked,
      autoDetectReactSegments: el.chkReactSegments.checked,
      packNonOverlappingMobile: el.chkPackMobile.checked,
      autoCutMobile: el.chkAutoCutMobile?.checked !== false,
      stabilizeMobile: el.chkStabilizeMobile?.checked !== false,
      stabilizeKeptOnly: el.chkStabilizeKeptOnly?.checked !== false,
      stabilizePreset: el.selStabilizePreset?.value || 'balanced',
      mobileDirector: getMobileDirectorOptions(),
      files: state.files.map((f) => ({
        filePath: f.filePath,
        role: f.role,
        syncAudioTrack: f.syncAudioTrack,
        exportAudioTrack: f.exportAudioTrack,
        ignoreVideo: f.ignoreVideo
      }))
    });
    if (data.result) {
      state.syncResult = data.result;
      stopLiveSyncUi('done');
      renderTimelineCanvas();
      renderPlacements();
      showToast(`Synced ${data.result.placements.length} clip placements!`);
    }
  } catch (err) {
    if (/cancel/i.test(err.message)) {
      stopLiveSyncUi('cancelled');
    } else {
      stopLiveSyncUi('error');
      el.progressLabel.textContent = err.message;
      showToast(`Sync failed: ${err.message}`);
    }
  }
};

el.btnCancelSync.onclick = async () => {
  el.btnCancelSync.disabled = true;
  el.heartbeatText.textContent = 'Cancelling...';
  try {
    await api('/api/cancel-sync', 'POST');
  } finally {
    el.btnCancelSync.disabled = false;
  }
};

el.btnReExport.onclick = reExportCurrent;

el.btnCopyPath.onclick = async () => {
  if (!state.syncResult?.fcpxmlPath) return;
  await navigator.clipboard.writeText(state.syncResult.fcpxmlPath);
  showToast('Copied FCPXML path to clipboard');
};

el.btnReveal.onclick = async () => {
  if (!state.syncResult?.fcpxmlPath) return;
  await api('/api/reveal-file', 'POST', { filePath: state.syncResult.fcpxmlPath });
};

el.btnZoomIn.onclick = () => {
  state.zoom = Math.min(8, Number((state.zoom * 1.4).toFixed(2)));
  el.zoomLabel.textContent = `${state.zoom.toFixed(1)}x`;
  renderTimelineCanvas();
};

el.btnZoomOut.onclick = () => {
  state.zoom = Math.max(1, Number((state.zoom / 1.4).toFixed(2)));
  el.zoomLabel.textContent = `${state.zoom.toFixed(1)}x`;
  renderTimelineCanvas();
};

// Browser drag-and-drop fallback (resolves names against known folders or prompts Native Drop Pad)
el.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.dropZone.classList.add('dragover');
});
el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('dragover'));
el.dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  el.dropZone.classList.remove('dragover');
  const dropped = [...(e.dataTransfer?.files || [])];
  if (dropped.length === 0) return;

  // Some Chromium builds expose .path in app context, otherwise match via known shoot folders
  const directPaths = dropped.map((f) => f.path).filter(Boolean);
  if (directPaths.length > 0) {
    const res = await api('/api/add-paths', 'POST', { paths: directPaths });
    state.files = res.files;
    renderFiles();
    return;
  }

  const names = dropped.map((f) => f.name);
  const res = await api('/api/resolve-dropped-names', 'POST', { names });
  if (res.matchedCount > 0) {
    state.files = res.files;
    renderFiles();
    showToast(`Matched ${res.matchedCount} dropped file(s) from shoot folder`);
  } else {
    showToast('Browser security hides full paths — use Native Drop Pad or Add Files/Folder!');
    await api('/api/launch-drop-pad', 'POST');
  }
});

init().catch((err) => showToast(`Init error: ${err.message}`));
