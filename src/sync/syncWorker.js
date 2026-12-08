import { parentPort, workerData } from 'node:worker_threads';
import { runSyncPipeline } from './syncService.js';
import { killActiveDecoders } from '../media/audioDecoder.js';

process.on('exit', () => {
  killActiveDecoders();
});

parentPort.on('message', (msg) => {
  if (msg && msg.type === 'cancel') {
    killActiveDecoders();
    process.exit(0);
  }
});

runSyncPipeline(
  workerData.files,
  workerData.options,
  (ev) => {
    parentPort.postMessage({ type: 'progress', data: ev });
  }
)
  .then((result) => {
    parentPort.postMessage({ type: 'done', result });
  })
  .catch((err) => {
    parentPort.postMessage({ type: 'error', error: err.message || String(err) });
  });
