#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { runSyncPipeline } from '../sync/syncService.js';

function parseArgs(argv) {
  const opts = {
    files: [],
    filesJson: null,
    mode: 'stacked',
    muteScratchAudio: true,
    autoDetectReactSegments: true,
    packNonOverlappingMobile: false,
    timelineName: '',
    outPath: '',
    reportPath: '',
    masterId: ''
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--files') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.files.push(argv[++i]);
      }
    } else if (arg === '--files-json') {
      opts.filesJson = argv[++i];
    } else if (arg === '--mode') {
      opts.mode = argv[++i] === 'multicam' ? 'multicam' : 'stacked';
    } else if (arg === '--mute-scratch') {
      opts.muteScratchAudio = argv[++i] !== 'false';
    } else if (arg === '--react-segments') {
      opts.autoDetectReactSegments = argv[++i] !== 'false';
    } else if (arg === '--pack-mobile') {
      opts.packNonOverlappingMobile = argv[++i] === 'true';
    } else if (arg === '--timeline-name') {
      opts.timelineName = argv[++i] || '';
    } else if (arg === '--out') {
      opts.outPath = argv[++i] || '';
    } else if (arg === '--report') {
      opts.reportPath = argv[++i] || '';
    } else if (arg === '--master') {
      opts.masterId = argv[++i] || '';
    } else if (!arg.startsWith('--')) {
      opts.files.push(arg);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.filesJson) {
    const raw = await fs.readFile(path.resolve(opts.filesJson), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      opts.files.push(...parsed);
    } else if (Array.isArray(parsed.files)) {
      opts.files.push(...parsed.files);
    }
  }

  if (opts.files.length < 2) {
    console.error('Usage: node src/cli/syncCli.js --files <file1> <file2> ... [--mode stacked|multicam] [--mute-scratch true|false] [--react-segments true|false] [--timeline-name Name] [--out out.fcpxml]');
    process.exit(1);
  }

  const result = await runSyncPipeline(
    opts.files,
    {
      mode: opts.mode,
      muteScratchAudio: opts.muteScratchAudio,
      autoDetectReactSegments: opts.autoDetectReactSegments,
      packNonOverlappingMobile: opts.packNonOverlappingMobile,
      timelineName: opts.timelineName || undefined,
      outPath: opts.outPath || undefined,
      masterId: opts.masterId || undefined
    },
    (ev) => {
      if (process.stderr.isTTY) {
        process.stderr.write(`[${Math.round(ev.progress * 100)}%] ${ev.message}\n`);
      }
    }
  );

  if (opts.reportPath) {
    const outReport = path.resolve(opts.reportPath);
    await fs.mkdir(path.dirname(outReport), { recursive: true });
    await fs.writeFile(outReport, JSON.stringify(result, null, 2), 'utf8');
  }

  console.log(JSON.stringify({
    ok: true,
    fcpxmlPath: result.fcpxmlPath,
    timelineName: result.timelineName,
    mode: result.mode,
    placements: result.placements.length,
    unsynced: result.unsynced.length,
    totalDurationSec: result.totalDurationSec
  }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
