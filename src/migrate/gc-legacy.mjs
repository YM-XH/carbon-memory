import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout } from '../core/constants.mjs';
import { statSafe, walkFilesRecursive } from '../core/fs-atomic.mjs';
import { openIndexDb, openStateDb, checkIndexIntegrity } from '../storage/sqlite-db.mjs';

function dirSizeBytes(dir) {
  if (!statSafe(dir)?.isDirectory()) return 0;
  let total = 0;
  for (const f of walkFilesRecursive(dir)) {
    try { total += fs.statSync(f).size; } catch {}
  }
  return total;
}

// Standalone manual confirmation command: `ym migrate gc-legacy --confirm` (Spec §0.4.1 & §5.1.2)
// NEVER automatically called by `ym migrate v1`!
export function gcLegacy(root, { confirm = false, host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  if (!statSafe(layout.frozenLegacyDir)?.isDirectory()) {
    return {
      ok: true,
      removed: false,
      reason: 'no_frozen_legacy_dir',
      frozenDirBytes: 0,
      netFreedBytes: 0,
    };
  }

  // Verify Carbon v1.0 runtime is healthy BEFORE allowing any cleanup
  let stateConn;
  let indexConn;
  try {
    stateConn = openStateDb(root, { host, runtimeDir, readOnly: true });
    indexConn = openIndexDb(root, { host, runtimeDir, readOnly: false });
    const ic = checkIndexIntegrity(indexConn.db, { root });
    if (!ic.ok) {
      throw new Error(`Carbon v1.0 索引健康检查未通过，拒绝清理旧备份：${ic.issues.join('; ')}`);
    }
  } finally {
    try { stateConn?.db?.close(); } catch {}
    try { indexConn?.db?.close(); } catch {}
  }

  const frozenBytes = dirSizeBytes(layout.frozenLegacyDir);
  const parentDir = path.dirname(layout.root);
  let externalBackupBytes = 0;
  const externalBackups = [];
  if (statSafe(parentDir)?.isDirectory()) {
    for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (ent.isDirectory() && /^YM-memory-backup-pre-v1-/i.test(ent.name)) {
        const full = path.join(parentDir, ent.name);
        const bytes = dirSizeBytes(full);
        externalBackupBytes += bytes;
        externalBackups.push({ path: full, bytes });
      }
    }
  }

  if (!confirm) {
    return {
      ok: true,
      dryRun: true,
      removed: false,
      message: '预览模式：未删除任何文件。确认真实工作与学习复核无误后，请携带 --confirm 执行物理回收。',
      activeDirReductionBytes: frozenBytes,
      externalColdBackupBytes: externalBackupBytes,
      externalBackups,
      netDiskFreedBytes: 0,
    };
  }

  fs.rmSync(layout.frozenLegacyDir, { recursive: true, force: true });
  return {
    ok: true,
    dryRun: false,
    removed: true,
    removedPath: layout.frozenLegacyDir,
    activeDirReductionBytes: frozenBytes,
    externalColdBackupBytes: externalBackupBytes,
    externalBackups,
    netDiskFreedBytes: frozenBytes,
  };
}
