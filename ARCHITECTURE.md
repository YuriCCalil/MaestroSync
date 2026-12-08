# MaestroSync Architecture & Anti-Spaghetti Rules

## Dependency Direction (Strictly Acyclic — Zero Circular Imports)

```
src/ui/  ──►  src/server/  ──►  src/sync/  ──►  src/dsp/
                                           ──►  src/video/
                                           ──►  src/media/
                                           ──►  src/resolve/
```

## Module Boundaries

| Layer | Directory | Responsibility |
|---|---|---|
| **UI** | `src/ui/` | Browser/standalone app interface (`index.html`, `styles.css`, `app.js`). Communicates strictly via `/api/*` HTTP + SSE. Zero Node/FFmpeg logic. |
| **API / Server** | `src/server/` | Thin HTTP/SSE server (`appServer.js`, port `47891`), worker lifecycle, and Windows native dialog helpers (`windowsDialogs.js`). No DSP or video math. |
| **Orchestration** | `src/sync/` | Sync pipeline orchestrator (`syncService.js`) and `worker_threads` runner (`syncWorker.js`). Coordinates probing, decoding, graph solving, Smart Director, stabilization, and FCPXML export. |
| **DSP & Audio** | `src/dsp/` | Pure math/signal modules: `fft.js` (radix-2 FFT, GCC-PHAT), `features.js` (ring-buffer STFT + landmarks), `matcher.js` (continuous + react segment alignment), `graphSolver.js` (MST bridging + lane assignment), `audioCues.js` (10 Hz RMS energy & phrase/beat cut cues). |
| **Video Director & Stabilizers** | `src/video/` | `motionAnalyzer.js` (4 fps upright motion/framing/subject analysis), `cutRecommender.js` (3-Signal Smart Mobile Cut Director), `stabilizer.js` (thin orchestrator & window merger), and pluggable backends in `src/video/stabilizers/` (`gyroflowAdapter.js`, `openclFallback.js`, `vidstabFallback.js`, `ffmpegProgress.js`). |
| **Media I/O** | `src/media/` | Stateless FFprobe metadata + rotation (`ffprobe.js`), 16 kHz PCM decoder (`audioDecoder.js`), atomic multi-track lossless demux (`trackExtractor.js`), and Windows process-tree registry (`processRegistry.js`). |
| **Resolve Bridge** | `src/resolve/` | Rational time/VFR normalization (`rationalTime.js`), Stacked FCPXML 1.10 (`fcpxmlGenerator.js`), Multicam FCPXML (`fcpxmlMulticam.js`), and atomic state/cache persistence (`stateBridge.js`). |
| **Tests** | `tests/` | Deterministic unit & integration tests (`dsp.test.js`, `integration.test.js`, `videoDirector.test.js`) runnable via `npm test`. |

## Engineering Rules
1. **Atomic Persistence**: Every cache output (`.mp4`, `.m4a`, `.wav`) and state file (`latest.json`, `last-session.json`, `.fcpxml`) must write to a `.partial` / `.tmp` sibling and atomically `rename` only on success.
2. **Process Hygiene**: Every spawned `ffmpeg` or `Gyroflow.exe` subprocess must register with `processRegistry.js` so cancellation kills the entire Windows process tree (`/T /F`) with zero orphan leaks.
3. **Zero Silent Fallbacks**: GPU/NVENC errors must log the exact failure to `%APPDATA%\MaestroSync\stabilize.log` and surface active backend status to the UI.
4. **File Size Cap**: Keep orchestration and adapter modules single-responsibility and under ~400 lines; split new backends into dedicated files under `src/video/stabilizers/` or domain subdirectories.
5. **Zero Third-Party npm Bloat**: Pure Node.js v24 ESM + FFmpeg + portable `tools/gyroflow/Gyroflow.exe`.
