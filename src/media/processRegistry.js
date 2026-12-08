import { spawn } from 'node:child_process';

const activeProcs = new Set();

export function registerActiveProcess(proc) {
  if (proc) activeProcs.add(proc);
}

export function unregisterActiveProcess(proc) {
  if (proc) activeProcs.delete(proc);
}

export function killActiveProcesses() {
  for (const proc of activeProcs) {
    try {
      if (process.platform === 'win32' && proc.pid) {
        // Kill entire Windows process tree (/T /F) so child codecs/GPU helpers never leak on Cancel
        spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        }).unref();
      }
      proc.kill('SIGKILL');
    } catch {
      // process already exited
    }
  }
  activeProcs.clear();
}
