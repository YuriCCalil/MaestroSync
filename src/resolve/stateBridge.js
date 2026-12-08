import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export function getStateDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'MaestroSync');
}

export function getLatestStatePath() {
  return path.join(getStateDir(), 'latest.json');
}

export function getExportsDir() {
  return path.join(getStateDir(), 'exports');
}

export function getExtractedDir() {
  return path.join(getStateDir(), 'extracted');
}

export function getStabilizedDir() {
  return path.join(getStateDir(), 'stabilized');
}

export function getLastSessionPath() {
  return path.join(getStateDir(), 'last-session.json');
}

/**
 * Atomically write text/UTF-8 content via a same-directory temp file + rename so crashes
 * or cancellations never leave half-written JSON or FCPXML files on disk.
 */
export async function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function writeLastSession(sessionResult) {
  if (!sessionResult) return null;
  await writeFileAtomic(getLastSessionPath(), JSON.stringify(sessionResult, null, 2));
  return sessionResult;
}

export async function readLastSession() {
  try {
    const raw = await fs.readFile(getLastSessionPath(), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code !== 'ENOENT') console.warn('[stateBridge] Failed to read last-session.json:', err.message);
    return null;
  }
}

export async function writeLatestSyncState({
  fcpxmlPath,
  timelineName,
  mode,
  clipCount,
  unsyncedCount = 0,
  totalDurationSec = 0
}) {
  const payload = {
    fcpxmlPath: path.resolve(fcpxmlPath),
    timelineName,
    mode,
    clipCount,
    unsyncedCount,
    totalDurationSec: Number(totalDurationSec.toFixed(3)),
    generatedAt: new Date().toISOString()
  };
  await writeFileAtomic(getLatestStatePath(), JSON.stringify(payload, null, 2));
  return payload;
}

export async function readLatestSyncState() {
  try {
    const raw = await fs.readFile(getLatestStatePath(), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code !== 'ENOENT') console.warn('[stateBridge] Failed to read latest.json:', err.message);
    return null;
  }
}
