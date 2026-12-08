import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { checkFfmpegAvailable, probeMedia } from '../media/ffprobe.js';
import { expandInputPaths, exportSyncToFcpxml } from '../sync/syncService.js';
import { readLatestSyncState, readLastSession, writeLastSession } from '../resolve/stateBridge.js';
import {
  getResolveScriptInstallPath,
  launchNativeDropPad,
  pickNativeFiles,
  pickNativeFolder,
  revealInExplorer,
  runResolveScriptInstaller
} from './windowsDialogs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const UI_DIR = path.join(PROJECT_ROOT, 'src', 'ui');
const SCRIPTS_DIR = path.join(PROJECT_ROOT, 'scripts');
const SYNC_WORKER_PATH = path.join(PROJECT_ROOT, 'src', 'sync', 'syncWorker.js');

export const DEFAULT_PORT = Number(process.env.MAESTRO_SYNC_PORT) || 47891;
const SERVER_INSTANCE_ID = crypto.randomUUID();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new Error('Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

export function createAppServer() {
  const sseClients = new Set();
  const stagedFiles = new Map(); // id -> track metadata
  const knownFolders = new Set();
  let lastSyncResult = null;
  let syncInFlight = false;
  let activeWorker = null;
  let activeSyncStartedAt = 0;
  let activeLastProgress = null;
  let activeCancelRequested = false;

  // Restore last sync session on startup so users can re-export / pick tracks immediately
  readLastSession().then((saved) => {
    if (!saved || lastSyncResult) return;
    lastSyncResult = saved;
    if (stagedFiles.size === 0 && Array.isArray(saved.tracks)) {
      for (const tr of saved.tracks) {
        if (tr && tr.id && tr.filePath) {
          stagedFiles.set(tr.id, tr);
        }
      }
    }
  }).catch(() => {});

  const broadcast = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      client.write(msg);
    }
  };

  async function addLocalPaths(rawPaths) {
    const expanded = await expandInputPaths(rawPaths);
    const added = [];
    for (const p of expanded) {
      knownFolders.add(path.dirname(p));
      try {
        const meta = await probeMedia(p);
        stagedFiles.set(meta.id, meta);
        added.push(meta);
      } catch (err) {
        // Ignore unreadable files but continue probing rest
        console.error(`Probe failed for ${p}: ${err.message}`);
      }
    }
    if (added.length > 0) {
      broadcast('files-updated', { files: [...stagedFiles.values()] });
    }
    return added;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url, `http://127.0.0.1:${DEFAULT_PORT}`);
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ serverInstanceId: SERVER_INSTANCE_ID })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const ffmpeg = await checkFfmpegAvailable();
        const resolveScriptInstalled = await fileExists(getResolveScriptInstallPath());
        const latest = await readLatestSyncState();
        sendJson(res, 200, {
          ok: true,
          serverInstanceId: SERVER_INSTANCE_ID,
          ffmpegOk: ffmpeg.ok,
          ffmpegVersion: ffmpeg.version || ffmpeg.error,
          resolveScriptInstalled,
          resolveScriptPath: getResolveScriptInstallPath(),
          stagedFiles: [...stagedFiles.values()],
          syncInFlight,
          activeSyncElapsedMs: syncInFlight ? Date.now() - activeSyncStartedAt : 0,
          activeLastProgress,
          lastSyncResult,
          latestExport: latest
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pick-files') {
        const picked = await pickNativeFiles();
        const added = await addLocalPaths(picked);
        sendJson(res, 200, { ok: true, added, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pick-folder') {
        const folder = await pickNativeFolder();
        const added = folder ? await addLocalPaths([folder]) : [];
        sendJson(res, 200, { ok: true, folder, added, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/add-paths') {
        const body = await readJsonBody(req);
        const rawPaths = Array.isArray(body.paths) ? body.paths : [];
        const added = await addLocalPaths(rawPaths);
        sendJson(res, 200, { ok: true, added, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/resolve-dropped-names') {
        const body = await readJsonBody(req);
        const names = Array.isArray(body.names) ? body.names : [];
        const matched = [];
        for (const folder of knownFolders) {
          for (const name of names) {
            const candidate = path.join(folder, path.basename(name));
            if (await fileExists(candidate)) matched.push(candidate);
          }
        }
        const added = matched.length > 0 ? await addLocalPaths(matched) : [];
        sendJson(res, 200, { ok: true, matchedCount: matched.length, added, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/update-file') {
        const body = await readJsonBody(req);
        const item = stagedFiles.get(body.id);
        const resTrack = lastSyncResult?.tracks?.find((t) => t.id === body.id);
        if (!item && !resTrack) {
          sendJson(res, 404, { ok: false, error: 'File not found' });
          return;
        }
        for (const target of [item, resTrack]) {
          if (!target) continue;
          if (body.role) target.role = body.role;
          if (body.syncAudioTrack !== undefined) target.syncAudioTrack = String(body.syncAudioTrack);
          if (body.exportAudioTrack !== undefined) target.exportAudioTrack = String(body.exportAudioTrack);
          if (typeof body.ignoreVideo === 'boolean') target.ignoreVideo = body.ignoreVideo;
        }
        sendJson(res, 200, { ok: true, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/remove-file') {
        const body = await readJsonBody(req);
        if (body.clearAll) {
          stagedFiles.clear();
        } else if (body.id) {
          stagedFiles.delete(body.id);
        }
        broadcast('files-updated', { files: [...stagedFiles.values()] });
        sendJson(res, 200, { ok: true, files: [...stagedFiles.values()] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        if (syncInFlight) {
          sendJson(res, 409, { ok: false, error: 'A sync job is already running.' });
          return;
        }
        const body = await readJsonBody(req);
        const fileList = Array.isArray(body.files) && body.files.length > 0
          ? body.files
          : [...stagedFiles.values()].map((f) => ({
              filePath: f.filePath,
              role: f.role,
              syncAudioTrack: f.syncAudioTrack,
              exportAudioTrack: f.exportAudioTrack,
              ignoreVideo: f.ignoreVideo
            }));

        if (fileList.length < 2) {
          sendJson(res, 400, { ok: false, error: 'Please add at least 2 files to synchronize.' });
          return;
        }

        syncInFlight = true;
        activeCancelRequested = false;
        activeSyncStartedAt = Date.now();
        activeLastProgress = {
          stage: 'decode',
          message: 'Starting audio sync engine...',
          progress: 0.02,
          timestamp: Date.now()
        };
        broadcast('sync-progress', { ...activeLastProgress, elapsedMs: 0 });

        const heartbeatTimer = setInterval(() => {
          if (!syncInFlight) return;
          broadcast('sync-heartbeat', {
            elapsedMs: Date.now() - activeSyncStartedAt,
            stage: activeLastProgress?.stage || 'working',
            message: activeLastProgress?.message || 'Working...',
            progress: activeLastProgress?.progress || 0
          });
        }, 1000);

        const cleanupWorkerState = () => {
          clearInterval(heartbeatTimer);
          syncInFlight = false;
          activeWorker = null;
          activeLastProgress = null;
        };

        await new Promise((resolveWorker) => {
          let settled = false;
          const finish = (status, payload) => {
            if (settled) return;
            settled = true;
            cleanupWorkerState();
            sendJson(res, status, payload);
            resolveWorker();
          };

          const worker = new Worker(SYNC_WORKER_PATH, {
            workerData: {
              files: fileList,
              options: {
                timelineName: body.timelineName,
                mode: body.mode || 'stacked',
                masterId: body.masterId,
                muteScratchAudio: body.muteScratchAudio !== false,
                autoDetectReactSegments: body.autoDetectReactSegments !== false,
                packNonOverlappingMobile: Boolean(body.packNonOverlappingMobile),
                autoCutMobile: body.autoCutMobile !== false,
                stabilizeMobile: Boolean(body.stabilizeMobile),
                stabilizeKeptOnly: body.stabilizeKeptOnly !== false,
                stabilizePreset: body.stabilizePreset || 'balanced',
                useStabilizedMobile: body.useStabilizedMobile !== false,
                mobileDirector: body.mobileDirector || {}
              }
            }
          });
          activeWorker = worker;

          worker.on('message', (msg) => {
            if (msg?.type === 'progress') {
              activeLastProgress = msg.data;
              broadcast('sync-progress', {
                ...msg.data,
                elapsedMs: Date.now() - activeSyncStartedAt
              });
            } else if (msg?.type === 'done') {
              lastSyncResult = msg.result;
              writeLastSession(lastSyncResult).catch(() => {});
              broadcast('sync-complete', msg.result);
              finish(200, { ok: true, result: msg.result });
            } else if (msg?.type === 'error') {
              broadcast('sync-error', { error: msg.error });
              finish(500, { ok: false, error: msg.error });
            }
          });

          worker.on('error', (err) => {
            broadcast('sync-error', { error: err.message });
            finish(500, { ok: false, error: err.message });
          });

          worker.on('exit', (code) => {
            if (settled) return;
            if (activeCancelRequested) {
              broadcast('sync-cancelled', { message: 'Sync cancelled by user.' });
              finish(200, { ok: false, cancelled: true, error: 'Sync cancelled by user.' });
            } else {
              broadcast('sync-error', { error: `Sync worker exited unexpectedly (code ${code})` });
              finish(500, { ok: false, error: `Sync worker exited unexpectedly (code ${code})` });
            }
          });
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/cancel-sync') {
        if (!syncInFlight || !activeWorker) {
          sendJson(res, 200, { ok: true, cancelled: false });
          return;
        }
        activeCancelRequested = true;
        try {
          activeWorker.postMessage({ type: 'cancel' });
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (activeWorker) {
            activeWorker.terminate().catch(() => {});
          }
        }, 250);
        sendJson(res, 200, { ok: true, cancelled: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/export') {
        const body = await readJsonBody(req);
        if (!lastSyncResult && !body.placements) {
          sendJson(res, 400, { ok: false, error: 'Run Analyze & Sync first before re-exporting.' });
          return;
        }
        const tracks = body.tracks || lastSyncResult.tracks;
        const placements = body.placements || lastSyncResult.placements;
        const timelineName = body.timelineName || lastSyncResult.timelineName;
        const mode = body.mode === 'multicam' ? 'multicam' : 'stacked';
        const muteScratchAudio = body.muteScratchAudio !== false;

        const exported = await exportSyncToFcpxml({
          timelineName,
          mode,
          tracks,
          placements,
          unsynced: lastSyncResult?.unsynced || [],
          anchorId: body.anchorId || lastSyncResult?.anchorId,
          totalDurationSec: lastSyncResult?.totalDurationSec || 0,
          options: {
            anchorId: body.anchorId || lastSyncResult?.anchorId,
            muteScratchAudio,
            autoCutMobile: body.autoCutMobile !== false,
            useStabilizedMobile: body.useStabilizedMobile !== false,
            recomputeCuts: Boolean(body.recomputeCuts),
            mobileDirector: body.mobileDirector
          }
        });

        if (lastSyncResult) {
          lastSyncResult.mode = mode;
          lastSyncResult.timelineName = timelineName;
          lastSyncResult.tracks = exported.tracks || tracks;
          lastSyncResult.placements = placements;
          lastSyncResult.fcpxmlPath = exported.fcpxmlPath;
          lastSyncResult.state = exported.state;
          await writeLastSession(lastSyncResult);
        }

        sendJson(res, 200, { ok: true, ...exported });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/launch-drop-pad') {
        launchNativeDropPad(SCRIPTS_DIR, DEFAULT_PORT);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reveal-file') {
        const body = await readJsonBody(req);
        if (body.filePath && (await fileExists(body.filePath))) {
          revealInExplorer(body.filePath);
          sendJson(res, 200, { ok: true });
        } else {
          sendJson(res, 404, { ok: false, error: 'File not found' });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/install-resolve-script') {
        const output = await runResolveScriptInstaller(SCRIPTS_DIR);
        const installed = await fileExists(getResolveScriptInstallPath());
        sendJson(res, 200, {
          ok: installed,
          resolveScriptInstalled: installed,
          resolveScriptPath: getResolveScriptInstallPath(),
          output
        });
        return;
      }

      // Serve static UI assets
      if (req.method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(UI_DIR, rel));
        if (!safePath.startsWith(UI_DIR)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        try {
          const data = await fs.readFile(safePath);
          const ext = path.extname(safePath).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          res.end(data);
        } catch {
          res.writeHead(404);
          res.end('Not found');
        }
        return;
      }

      res.writeHead(405);
      res.end('Method Not Allowed');
    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
    }
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createAppServer();
  server.listen(DEFAULT_PORT, '127.0.0.1', () => {
    console.log(`MaestroSync server listening at http://127.0.0.1:${DEFAULT_PORT}`);
  });
}
