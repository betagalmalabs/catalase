import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { restorePreferences } from './fixtures/preferences';

/**
 * Deletes the backend temp directories this RUN stranded.
 *
 * The bundled ai-backend is a PyInstaller one-file build: it unpacks itself into
 * %TEMP%/_MEI<random> (~150-216MB) and its bootloader removes that directory only when it
 * exits on its own. 0.1.0 fixed the app's side of this, and the suite now stops backends
 * gracefully, but two things still strand directories: the test that deliberately
 * simulates a backend crash, and any app that had to be force-killed after a close timed
 * out.
 *
 * Without this sweep that is enough to matter. A full run left 137 directories behind and
 * took a 650GB disk to 0 bytes free mid-run, which then failed the run for reasons that
 * had nothing to do with the app. The 0.0.4 assessment hit the same wall twice from the
 * app's own leak; there is no reason to reintroduce it from the harness.
 *
 * SAFETY: only directories that appeared DURING this run are removed, using the snapshot
 * global-setup.ts took. `_MEI*` is a generic PyInstaller name and may belong to another
 * application entirely, so pre-existing ones are never touched. A directory still in use
 * fails to delete and is left alone.
 */
export default function globalTeardown(): void {
  // Restore the tester's preferences first, so it happens even if the sweep below throws.
  try {
    restorePreferences();
  } catch (err) {
    console.warn(`[global-teardown] could not restore preferences: ${err}`);
  }

  const snapshotPath = path.join(os.tmpdir(), 'catalase-e2e-mei-baseline.json');

  let baseline: string[] = [];
  try {
    baseline = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
  } catch {
    // No baseline (setup never ran, or it was cleaned up): do nothing rather than guess,
    // since without it there is no way to tell our directories from another app's.
    return;
  }

  const known = new Set(baseline);
  let removed = 0;
  let freedBytes = 0;
  let skipped = 0;

  // Both extraction roots, and the baseline now holds ABSOLUTE paths -- see
  // global-setup.ts's snapshotExistingMeiDirs for why.
  const roots = [os.tmpdir()];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'catalase-desktop', 'backend-tmp'));
  const candidates = roots.flatMap((root) => {
    try {
      return fs.readdirSync(root).map((n) => path.join(root, n));
    } catch {
      return [];
    }
  });

  for (const full of candidates) {
    const name = path.basename(full);
    if (!name.startsWith('_MEI') || known.has(full)) continue;
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      let size = 0;
      for (const f of fs.readdirSync(full, { recursive: true, withFileTypes: true }) as any[]) {
        try {
          if (f.isFile()) size += fs.statSync(path.join(f.parentPath ?? f.path ?? full, f.name)).size;
        } catch {
          /* raced with deletion */
        }
      }
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
      freedBytes += size;
    } catch {
      skipped++; // still in use
    }
  }

  try {
    fs.rmSync(snapshotPath, { force: true });
  } catch {
    /* not important */
  }

  if (removed || skipped) {
    const gb = (freedBytes / 1024 ** 3).toFixed(2);
    console.log(`[global-teardown] removed ${removed} leaked backend temp dir(s), ~${gb} GB; skipped ${skipped} still in use.`);
  }
}
