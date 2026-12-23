// Keeps a command and everything it starts on the performance cores of a processor that has two kinds.
//
// Windows gives short-lived background processes to the efficiency cores, more so while nobody is at the keyboard. The
// smoke starts thousands of them (git, gh, tsh, node), which then wait in line for four cores while the others idle:
// on a 6+4 core laptop the whole run took 460 seconds that way and 126 on the performance cores.
import { execFile } from 'node:child_process';

/**
 * The logical processors of the performance cores, as an affinity mask, or 0 when there is nothing to pick. Only the
 * performance cores have two threads each, and they are numbered first, so the counts tell: 10 cores with 16 threads
 * are 6 of one kind (the first 12) and 4 of the other. Without two threads, or on one kind of core, nothing changes.
 */
export function performanceMask(cores, logical) {
  const performance = logical - cores;
  // A mask reaches 64 processors, and a number is only exact below that.
  if (!(performance > 1 && performance < cores) || logical > 52) return 0;
  return 2 ** (performance * 2) - 1;
}

/**
 * Move this process to the performance cores; what it starts from then on goes with it. Nothing else on the computer
 * changes. Resolves to how many logical processors it has now, or null when it was left as it was.
 */
export async function usePerformanceCores() {
  if (process.platform !== 'win32') return null;
  const [cores, logical, sockets] = (await powershell(`$c = @(Get-CimInstance Win32_Processor -Property NumberOfCores, NumberOfLogicalProcessors); "$($c[0].NumberOfCores) $($c[0].NumberOfLogicalProcessors) $($c.Count)"`)).split(' ').map(Number);
  const mask = sockets === 1 ? performanceMask(cores, logical) : 0;
  if (!mask) return null;
  // Whoever started this may have given it fewer processors already; it never gets more than those.
  const set = Number(await powershell(`$p = Get-Process -Id ${process.pid}; $m = [long]$p.ProcessorAffinity -band ${mask}; if ($m) { $p.ProcessorAffinity = [IntPtr]$m }; $m`));
  return set ? set.toString(2).replaceAll('0', '').length : null;
}

/** What a PowerShell command prints, or nothing when it fails or takes too long: this only makes things faster. */
function powershell(command) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(err ? '' : stdout.trim()));
  });
}
