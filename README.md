# MaestroSync — DaVinci Resolve Audio Sync, Smart Cut Director & GPU Stabilizer

**MaestroSync** is a standalone Windows desktop/tray app and **DaVinci Resolve Free & Studio** plugin built for music creators, live concert editors, and reaction channels. Drop your static camera, mobile cameras, screen recordings, and multi-track OBS audio files to generate a frame-accurate, GPU-stabilized, beat-snapped timeline in minutes.

---

## Features
- **Works with DaVinci Resolve Free & Studio (19–21+)**: Exports FCPXML 1.10 (**Stacked Multi-Track Timeline** or **Multicam Clip**) and includes 1-click Resolve scripts (`Workspace → Scripts → MaestroSync` and `MaestroSync - Import Latest`).
- **Music, Speech & Beat-Accurate Audio Sync**: Hybrid constellation landmarks + 6-band onset flux GCC-PHAT + 24-band harmonic cosine similarity. Handles both continuous recordings and paused/restarted/rewound reaction songs.
- **Arbitrary N-Track OBS Multi-Track Audio**: Supports 2, 3, 4, 6+ audio tracks (e.g., Screen + Raw Mic + NVIDIA Broadcast Mic) with lossless sidecar demuxing onto independent Resolve audio lanes (`A1..AN`), plus per-file **Keep All Tracks** or **Keep Only Track k**.
- **Cinema-Grade GPU Video Stabilization**: Powered by **Gyroflow GPU** (optical-flow + per-row rolling-shutter correction + adaptive dynamic zoom — no gyro metadata required), with automatic OpenCL + NVENC fallback and **Stabilize Kept Cuts Only (±2s handles)** fast mode.
- **4-Signal Smart Mobile Cut Director**:
  - **YOLOv8n DirectML GPU** performer/subject presence & Rule-of-Thirds framing detection (rejects textured floors, empty walls, ceilings, pockets).
  - **Tenengrad + Laplacian** sharpness & kinematic pan-coherence (rejects out-of-focus hunting, whip-pans, and long handheld holds → cuts back to Static Camera).
  - **Musical Phrase & Beat-Snapped Cuts**: Aligns cut-in/out boundaries to natural musical phrase dips and downbeats (`±0.35s`) from the synced master audio track.
- **Native Windows Tray App**: Crisp 9-DPI HiDPI icon, persistent system tray host, silent `-Minimized` Windows startup option, zero console windows.

---

## Quick Install (Windows 10/11 x64 — Zero Prerequisites)

### Option 1: All-in-One Windows Installer (Recommended)
1. Download **`MaestroSync-Setup-v1.0.0-win64.exe`** from [**GitHub Releases**](https://github.com/YuriCCalil/MaestroSync/releases/latest).
2. Run the installer (no admin rights required):
   - Installs MaestroSync with bundled Node.js runtime, FFmpeg/FFprobe, Gyroflow GPU, and YOLOv8n ONNX.
   - Automatically installs the DaVinci Resolve plugin scripts (`Workspace → Scripts → MaestroSync` & `MaestroSync - Import Latest`).
   - Creates Desktop & Start Menu shortcuts, optional silent Windows startup, and clean **Apps & Features** uninstall support.

### Option 2: Portable ZIP (No Install)
1. Download **`MaestroSync-v1.0.0-win64-portable.zip`** from [**GitHub Releases**](https://github.com/YuriCCalil/MaestroSync/releases/latest).
2. Extract anywhere (for example, `C:\Apps\MaestroSync`) and double-click **`Install-MaestroSync.bat`**.
3. *(Optional)* Right-click the MaestroSync tray icon → **Start with Windows (Minimized)** for silent boot startup.

> **Uninstall (Portable)**: Run `Uninstall-MaestroSync.bat` and delete the folder.

---

## Building from Source / Creating a GitHub Release
Requirements for building from source: Windows 10/11 x64, Node.js 20+, FFmpeg in `PATH`, and [Inno Setup 6](https://jrsoftware.org/isinfo.php) (for the `.exe` installer).

```powershell
npm install
npm test
npm run build:release       # Builds Setup EXE + Portable ZIP + SHA256SUMS.txt in dist/
npm run build:release:lite  # Builds lightweight ZIP (requires system Node.js + FFmpeg)
```

Upload `dist/MaestroSync-Setup-v1.0.0-win64.exe`, `dist/MaestroSync-v1.0.0-win64-portable.zip`, and `dist/SHA256SUMS.txt` directly to GitHub Releases.

---

## Architecture & Contributing
See [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries, atomic cache rules, and process hygiene standards. Licensed under the [MIT License](LICENSE).
