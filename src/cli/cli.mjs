import fs from 'node:fs';
import path from 'node:path';
import { CARBON_VERSION, PROTOCOL_VERSION, resolveLayout } from '../core/constants.mjs';
import { statSafe, walkFilesRecursive } from '../core/fs-atomic.mjs';
import { checkIndexIntegrity, compactRuntimeStorage, openIndexDb, openStateDb, probeSqliteRuntime, verifyDdlCompleteness } from '../storage/sqlite-db.mjs';
import { DEFAULT_MAX_RECOVERY_SNAPSHOTS } from '../storage/recovery.mjs';
import { materializeIndex } from '../domain/materializer.mjs';
import { WorkHandlers } from '../mcp/work-handlers.mjs';
import { evaluateDreamingSchedule, evaluateFinalLearningSchedule, resolveStage2Backend } from '../learning/dreaming.mjs';
import { scanVaultStructuralAnomalies, seedFinalLearningBaseline } from '../learning/final-radar.mjs';
import { launchDreamingCycle, runAutomaticFinalLearningStage } from '../mcp/dashboard/learning-actions.mjs';
import { runAutoCollection } from '../mcp/dashboard/corpus-actions.mjs';
import { resolveAllCorpusSources } from '../corpus/source-resolver.mjs';
import { listProviderProfiles, resolveStageModelConfig, STAGE_MODEL_DEFAULTS } from '../learning/providers.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { manageInstallation } from '../platform/installer.mjs';
import { applySelfUpdate, checkForUpdates, readCachedUpdateStatus } from '../platform/updater.mjs';
import { getIdleMillisecondsAsync } from '../platform/win-powershell.mjs';
import {
  readWorkspaceMounts,
  removeWorkspaceMount,
  upsertWorkspaceMount,
  workspaceMountsPath,
} from '../platform/workspace-mounts.mjs';
import { migrateV1 } from '../migrate/migrate-v1.mjs';
import { gcLegacy } from '../migrate/gc-legacy.mjs';
import { previewRelearn, startRelearn, summarizeRelearnRun } from '../learning/relearn.mjs';
import { executeRelearnRun } from '../mcp/dashboard/learning-actions.mjs';
import { loadProviderProfile } from '../learning/providers.mjs';

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function outJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

const SYNC_DUP_FILE_RE = / \(\d+\)(?:\.[^./\\]+)?$/;
const RUNTIME_LOCAL_PATH_RE = /(?:[A-Za-z]:\\Users\\[^\\\s`"'<>)]+|\/Users\/[^/\s`"'<>)]+)/;

function runReadOnlyAssetAudit(root, stateDb, indexDb, { runtimeDir = null } = {}) {
  const layout = resolveLayout(root, { runtimeDir });

  // 1. Orphan published non-rule memories (empty memberships; self/idea/craft are standalone zones in 0.13.0)
  const orphanPublishedMemories = indexDb
    .prepare(
      "SELECT id, mem_type FROM entries WHERE space = 'main' AND publication = 'published' AND form = 'memory' AND mem_type NOT IN ('rule', 'idea') AND COALESCE(zone, '') NOT IN ('self', 'idea', 'craft') AND lifecycle = 'active' AND historical = 0 AND (memberships_json = '[]' OR memberships_json IS NULL) ORDER BY id ASC",
    )
    .all()
    .map((r) => r.id);

  // 2. Missing main-space basis archive blobs (real missing files only; older pinned versions are valid by design!)
  const activeBasisRows = indexDb
    .prepare("SELECT id, basis_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND historical = 0 AND basis_json != '[]'")
    .all();
  const missingMainBasisBlobs = [];
  for (const row of activeBasisRows) {
    let basis = [];
    try { basis = JSON.parse(row.basis_json || '[]'); } catch {}
    for (const b of basis) {
      if (!b?.id || !b?.version) continue;
      if ((b.space || 'main') !== 'main') continue;
      const blob = path.join(layout.archiveDir, b.id, `${b.version}.md`);
      if (!statSafe(blob)?.isFile()) {
        missingMainBasisBlobs.push({ entryId: row.id, basisId: b.id, version: b.version });
      }
    }
  }

  // 3. Duplicate sync conflict copies `(1)` in active Tier-1 dirs
  const duplicateConflictFiles = [];
  for (const dir of [layout.skillsDir, layout.verifiedDir, layout.candidateDir, layout.workDir]) {
    if (!statSafe(dir)?.isDirectory()) continue;
    for (const fp of walkFilesRecursive(dir)) {
      const rel = path.relative(root, fp).replace(/\\/g, '/');
      if (rel.includes('/__pycache__/') || /\.py[cod]$/i.test(rel)) continue;
      if (SYNC_DUP_FILE_RE.test(path.basename(fp))) {
        duplicateConflictFiles.push(rel);
      }
    }
  }

  // 4. Hardcoded local user paths ONLY in executable/config asset dirs (never historical memory prose!)
  const hardcodedPathsInRuntimeAssets = [];
  const runtimeAssetDirs = [layout.skillsDir, layout.workDir, path.join(root, 'plugins')];
  for (const dir of runtimeAssetDirs) {
    if (!statSafe(dir)?.isDirectory()) continue;
    for (const fp of walkFilesRecursive(dir)) {
      const rel = path.relative(root, fp).replace(/\\/g, '/');
      if (rel.includes('/__pycache__/') || !/\.(md|json|py|mjs|js|ps1|sh)$/i.test(rel)) continue;
      if (rel.endsWith('plugin.json') || rel.endsWith('SKILL.md')) continue;
      try {
        const txt = fs.readFileSync(fp, 'utf8');
        if (RUNTIME_LOCAL_PATH_RE.test(txt)) {
          hardcodedPathsInRuntimeAssets.push(rel);
        }
      } catch {}
    }
  }

  const candidateRuleCount = indexDb
    .prepare("SELECT COUNT(*) AS c FROM entries WHERE space = 'main' AND publication = 'candidate' AND mem_type = 'rule' AND lifecycle = 'active' AND historical = 0")
    .get()?.c ?? 0;
  const workCheckpointCount = stateDb.prepare('SELECT COUNT(*) AS c FROM work_checkpoints').get()?.c ?? 0;

  return {
    orphanPublishedMemories,
    missingMainBasisBlobs,
    duplicateConflictFiles,
    hardcodedPathsInRuntimeAssets,
    candidateRuleCount,
    workCheckpointCount,
  };
}

export async function runCli(argv, { defaultRoot = process.cwd() } = {}) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos[0] || 'help';
  const root = path.resolve(flags.library || flags.root || process.env.YM_MEMORY_ROOT || defaultRoot);
  const runtimeDir = flags.runtime || process.env.YM_MEMORY_RUNTIME || null;

  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    outJson({ name: 'ym-memory', codename: 'Carbon', version: CARBON_VERSION, protocol: PROTOCOL_VERSION });
    return 0;
  }

  if (cmd === 'help' || cmd === '--help') {
    process.stdout.write(
      `YM-memory Carbon v${CARBON_VERSION} (${PROTOCOL_VERSION})\n` +
      'Commands:\n' +
      '  status                      Show VisibilityVector, dual SQLite & queue status\n' +
      '  doctor                      Run full DDL, FTS5 integrity-check(1) & runtime check\n' +
      '  catalog [id]                Browse catalog or relations (--view relations)\n' +
      '  search <query>              Parameter-aware memory search (--project <id>)\n' +
      '  read <id>                   Read entry (--history | --task-context | --claim <text>)\n' +
      '  remember <text>             Explicit user maintenance (--action create|update|deactivate|release_protection)\n' +
      '  relearn preview|start|summary  Independent relearning run (--project/--domain/--since/--until/--previous-model/--entry/--include-skipped/--all/--fresh-prelearning)\n' +
      '  materialize                 Rebuild index.sqlite from Tier 1 authoritative files\n' +
      '  compact                     Clean historical bloat, checkpoint WAL, VACUUM & prune snapshots (--keep-snapshots N --vacuum --fresh-snapshot)\n' +
      '  install|update|uninstall    Manage Codex & Antigravity MCP + hooks (--client all|codex|antigravity)\n' +
      '  self-update status|check|apply  Check GitHub releases/tags & safely auto-update code without touching data\n' +
      '  check-update                Alias for `self-update check --force`\n' +
      '  migrate v1                  Non-destructive migration from v0.10.2 (freezes .ym-learning)\n' +
      '  migrate gc-legacy --confirm Clean up frozen .ym-learning.frozen-pre-v1 after verification\n' +
      '  mount [list|set|remove]     Manage Tier-2 host-local workspace->project mounts\n' +
      '  collect [--source <p>]      Auto-detect & ingest Codex / Antigravity transcripts (zero path input)\n' +
      '  profile                     Inspect configured provider profiles & per-stage reasoning/output matrix\n' +
      '  dream check|run             Evaluate or run automated Dreaming (with auto-collection)\n' +
      '  final check|radar|seed-baseline|run  L0 radar, baseline seeding, schedule check or run strong-model final learning\n',
    );
    return 0;
  }

  if (cmd === 'install' || cmd === 'update' || cmd === 'uninstall') {
    const res = manageInstallation({
      action: cmd,
      client: flags.client || 'all',
      root,
      dryRun: Boolean(flags['dry-run']),
      antigravityConfig: flags['antigravity-config'] || null,
    });
    outJson(res);
    return 0;
  }

  if (cmd === 'check-update' || cmd === 'self-update') {
    const policy = loadPolicy(root, { runtimeDir });
    const sub = cmd === 'check-update' ? 'check' : (pos[1] || 'status');
    const channel = flags.channel || null;
    if (sub === 'status') {
      outJson(readCachedUpdateStatus(root, { policy, runtimeDir }));
      return 0;
    }
    if (sub === 'check') {
      const res = await checkForUpdates({
        root,
        policy,
        runtimeDir,
        force: cmd === 'check-update' ? true : Boolean(flags.force),
        channel,
      });
      outJson(res);
      return res.ok ? 0 : 1;
    }
    if (sub === 'apply') {
      const res = await applySelfUpdate({
        root,
        policy,
        runtimeDir,
        channel,
        targetVersion: flags.version || null,
        force: Boolean(flags.force),
        dryRun: Boolean(flags['dry-run']),
        skipInstallSync: Boolean(flags['skip-install-sync']),
      });
      outJson(res);
      return res.ok ? 0 : 1;
    }
    throw new Error(`Unknown self-update subcommand: ${sub} (use 'status', 'check', or 'apply')`);
  }

  if (cmd === 'profile') {
    const policy = loadPolicy(root, { runtimeDir });
    const profiles = listProviderProfiles(root, { runtimeDir });
    const out = profiles.map((p) => ({
      id: p.id,
      provider: p.provider,
      model: p.model,
      thinking: p.thinking ?? null,
      reasoningEffort: p.reasoningEffort ?? null,
      maxInputTokens: p.maxInputTokens ?? null,
      maxOutputTokens: p.maxOutputTokens ?? null,
      contextWindow: p.contextWindow ?? null,
      capabilities: p.capabilities ?? null,
      stageMatrix: Object.fromEntries(
        Object.keys(STAGE_MODEL_DEFAULTS).map((st) => [
          st,
          resolveStageModelConfig(p, st, { policyStageConfig: policy.learning?.stageConfig }),
        ]),
      ),
    }));
    outJson({ activeProfile: policy.dreaming?.profile ?? 'ds', profiles: out });
    return 0;
  }

  if (cmd === 'migrate') {
    const sub = pos[1];
    if (sub === 'v1') {
      const report = migrateV1(root, { runtimeDir });
      outJson(report);
      return 0;
    }
    if (sub === 'gc-legacy') {
      const report = gcLegacy(root, { confirm: Boolean(flags.confirm), runtimeDir });
      outJson(report);
      return 0;
    }
    throw new Error(`Unknown migrate subcommand '${sub}'. Use 'migrate v1' or 'migrate gc-legacy --confirm'.`);
  }

  // Commands operating on dual SQLite DBs — open read-only for pure query/diagnostic commands!
  const isReadOnlyCmd = (
    cmd === 'status' ||
    cmd === 'doctor' ||
    cmd === 'catalog' ||
    cmd === 'search' ||
    cmd === 'read' ||
    (cmd === 'mount' && (pos[1] || 'list') === 'list') ||
    (cmd === 'collect' && (flags.status || pos[1] === 'status')) ||
    (cmd === 'dream' && (pos[1] || 'check') === 'check') ||
    (cmd === 'final' && ['check', 'radar'].includes(pos[1] || 'check')) ||
    (cmd === 'relearn' && ['preview', 'summary'].includes(pos[1] || 'preview'))
  );
  const layoutForDb = resolveLayout(root, { runtimeDir });
  const bothDbsExist = Boolean(
    statSafe(layoutForDb.stateDbPath)?.isFile() &&
    statSafe(layoutForDb.indexDbPath)?.isFile(),
  );
  const useReadOnly = isReadOnlyCmd && bothDbsExist;
  // SQLite FTS5 `('integrity-check', 1)` executes as an INSERT, so `doctor` must open indexDb writable
  // while keeping stateDb strictly read-only.
  const indexReadOnly = useReadOnly && cmd !== 'doctor';
  const stateConn = openStateDb(root, { runtimeDir, readOnly: useReadOnly });
  const indexConn = openIndexDb(root, { runtimeDir, readOnly: indexReadOnly });
  if (useReadOnly) {
    stateConn.db._isReadOnly = true;
  }
  if (indexReadOnly) {
    indexConn.db._isReadOnly = true;
  }
  try {
    const handlers = new WorkHandlers({ root, stateDb: stateConn.db, indexDb: indexConn.db, runtimeDir });

    if (cmd === 'status') {
      outJson(handlers.handleStatus());
      return 0;
    }

    if (cmd === 'doctor') {
      const probe = probeSqliteRuntime();
      const ddl = verifyDdlCompleteness(stateConn.db, indexConn.db);
      const status = handlers.handleStatus();
      const integrity = checkIndexIntegrity(indexConn.db, { root, expectedSnapshotId: status.visibility.indexedSnapshotId });
      const assets = runReadOnlyAssetAudit(root, stateConn.db, indexConn.db, { runtimeDir });
      const radar = scanVaultStructuralAnomalies(stateConn.db, indexConn.db);
      let lastFinalLearningAt = null;
      try {
        const ts = stateConn.db
          .prepare("SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM learning_tasks WHERE mode = 'final_learning' AND status = 'completed'")
          .get()?.ts;
        lastFinalLearningAt = ts != null ? Number(ts) : null;
      } catch {}
      const report = {
        ok: ddl.ok && integrity.ok && probe.hasFts5 && assets.missingMainBasisBlobs.length === 0,
        version: CARBON_VERSION,
        protocol: PROTOCOL_VERSION,
        indexSchemaVersion: integrity.indexSchemaVersion,
        minWriterVersion: integrity.minWriterVersion,
        nullZoneCount: integrity.nullZoneCount,
        activeTopicCount: integrity.activeTopicCount,
        node: process.version,
        sqlite: probe,
        ddl,
        integrity,
        assets,
        freshnessAudit: {
          hasBaseline: radar.hasBaseline,
          lastFinalLearningAt,
          deltaChangedCount: radar.delta.changedCount,
          pressureScore: radar.pressureScore,
          openStaleFlagsCount: radar.coverageAudit.openStaleFlagsCount,
          actionableStaleFlagsCount: radar.coverageAudit.actionableStaleFlagsCount,
          coverageAudit: radar.coverageAudit,
        },
        visibility: status.visibility,
        entries: status.entries,
        queues: status.queues,
        alerts: status.alerts,
      };
      outJson(report);
      return report.ok ? 0 : 1;
    }

    if (cmd === 'materialize') {
      const res = materializeIndex(root, stateConn.db, indexConn.db, { includeCorpus: flags['no-corpus'] ? false : true, runtimeDir });
      outJson({ ok: true, ...res });
      return 0;
    }

    if (cmd === 'compact') {
      const keepSnapshots = flags['keep-snapshots'] !== undefined
        ? Number(flags['keep-snapshots'])
        : DEFAULT_MAX_RECOVERY_SNAPSHOTS;
      const res = compactRuntimeStorage({
        root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        runtimeDir,
        keepSnapshots,
        forceVacuum: Boolean(flags.vacuum),
        writeFreshSnapshot: Boolean(flags['fresh-snapshot']),
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'catalog') {
      const nodeId = pos[1];
      const res = handlers.handleCatalog({
        nodes: nodeId ? [{ id: nodeId }] : [],
        view: flags.view === 'relations' ? 'relations' : 'children',
        limit: flags.limit ? Number(flags.limit) : 25,
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'search') {
      const query = pos.slice(1).join(' ');
      const conditions = flags.project ? { project: flags.project } : {};
      const res = handlers.handleSearch({
        query,
        source: flags.source || 'memory',
        conditions,
        limit: flags.limit ? Number(flags.limit) : 10,
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'read') {
      const id = pos[1];
      if (!id) throw new Error('ym read requires <id>.');
      // CLI `ym read <id> --history` maps directly to section: 'history' (Spec §3.3.3 & Phase 2.2)
      const section = flags.history
        ? 'history'
        : flags['task-context']
          ? 'task_context'
          : flags.provenance
            ? 'provenance'
            : flags.updates
              ? 'updates'
              : 'body';
      const res = handlers.handleRead({
        items: [
          {
            target: { id, ...(flags.version ? { version: flags.version } : {}) },
            section,
            ...(flags.claim ? { claim: String(flags.claim) } : {}),
            ...(flags.part ? { part: String(flags.part) } : {}),
          },
        ],
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'remember') {
      const text = pos.slice(1).join(' ');
      const action = flags.action || (flags.id ? 'update' : 'create');
      const res = handlers.handleRemember({
        action,
        text: text || undefined,
        title: flags.title,
        id: flags.id,
        expectedVersion: flags['expected-version'],
        reason: flags.reason,
        zone: flags.zone,
        type: flags.type,
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'relearn') {
      const sub = pos[1] || 'preview';
      const policy = loadPolicy(root, { runtimeDir });
      const filters = {
        project: flags.project ?? null,
        domain: flags.domain ?? null,
        since: flags.since ?? null,
        until: flags.until ?? null,
        previousModel: flags['previous-model'] ?? null,
        entry: flags.entry ?? null,
        includeSkipped: Boolean(flags['include-skipped']),
        all: Boolean(flags.all),
      };
      const freshPrelearning = flags['fresh-prelearning'] === undefined
        ? 'auto'
        : (flags['fresh-prelearning'] === 'false' ? false : true);
      const profileId = flags.profile || policy.models?.formalLearning?.profile || policy.dreaming?.profile || null;
      const profile = profileId ? loadProviderProfile(root, profileId, { runtimeDir }) : null;
      if (sub === 'preview') {
        outJson(previewRelearn({ root, stateDb: stateConn.db, indexDb: indexConn.db, filters, freshPrelearning, profile, policy }));
        return 0;
      }
      if (sub === 'start') {
        const res = startRelearn({
          root, stateDb: stateConn.db, indexDb: indexConn.db, filters, freshPrelearning,
          expectedScopeHash: flags['scope-hash'] ?? null,
          profile, profileId, policy, runtimeDir,
        });
        if (res.ok && profile && !flags['queue-only']) {
          const execRes = await executeRelearnRun({
            root, stateDb: stateConn.db, indexDb: indexConn.db,
            runId: res.runId, profile, wait: true, runtimeDir,
          });
          outJson({ ...res, execution: execRes });
          return execRes.ok ? 0 : 1;
        }
        outJson(res);
        return res.ok ? 0 : 1;
      }
      if (sub === 'summary') {
        if (!flags.run && !pos[2]) throw new Error('Usage: ym relearn summary --run <runId>');
        outJson(summarizeRelearnRun(stateConn.db, indexConn.db, flags.run || pos[2]));
        return 0;
      }
      throw new Error(`Unknown relearn subcommand: ${sub} (use 'preview', 'start', or 'summary')`);
    }

    if (cmd === 'mount') {
      const sub = pos[1] || 'list';
      if (sub === 'list') {
        const doc = readWorkspaceMounts(root, { runtimeDir });
        outJson({ file: workspaceMountsPath(root, { runtimeDir }), mounts: doc.mounts });
        return 0;
      }
      if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        const targetPath = pos[2];
        if (!targetPath) throw new Error('ym mount remove requires <workspacePath>.');
        const res = removeWorkspaceMount(root, targetPath, { runtimeDir });
        outJson({ ok: true, ...res });
        return 0;
      }
      const isExplicitSet = sub === 'set' || sub === 'add';
      const workspacePath = isExplicitSet ? pos[2] : pos[1];
      const projectId = isExplicitSet ? pos[3] : pos[2];
      if (!workspacePath || !projectId) {
        throw new Error('Usage: ym mount [list] | ym mount set <workspacePath> <projectId> [--force] | ym mount remove <workspacePath>');
      }
      const projRow = indexConn.db
        .prepare("SELECT id, title FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND historical = 0 AND form = 'cognition' AND cognition_kind = 'project' AND lower(id) = lower(?) LIMIT 1")
        .get(projectId);
      if (!projRow && !flags.force) {
        const available = indexConn.db
          .prepare("SELECT id FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND historical = 0 AND form = 'cognition' AND cognition_kind = 'project' ORDER BY id ASC")
          .all()
          .map((r) => r.id);
        throw new Error(`Published project '${projectId}' not found (available: ${available.join(', ') || 'none'}). Pass --force to override.`);
      }
      const canonicalId = projRow?.id ?? projectId.trim();
      const res = upsertWorkspaceMount(root, { workspacePath, projectId: canonicalId }, { runtimeDir });
      outJson({ ok: true, projectId: canonicalId, projectTitle: projRow?.title ?? null, ...res });
      return 0;
    }

    if (cmd === 'collect') {
      const source = flags.source && ['codex', 'antigravity'].includes(flags.source) ? flags.source : null;
      if (flags.status || pos[1] === 'status') {
        outJson({ detectedSources: resolveAllCorpusSources({ root, runtimeDir }) });
        return 0;
      }
      const res = await runAutoCollection({
        root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        source,
        maxFiles: flags['max-files'] ? Number(flags['max-files']) : null,
        runtimeDir,
      });
      outJson(res);
      return 0;
    }

    if (cmd === 'dream') {
      const sub = pos[1] || 'check';
      if (sub === 'check') {
        const res = evaluateDreamingSchedule({ root, stateDb: stateConn.db, indexDb: indexConn.db, runtimeDir });
        outJson(res);
        return 0;
      }
      if (sub === 'run') {
        const policy = loadPolicy(root, { runtimeDir });
        const requiredIdleMs = Math.max(0, Number(policy.dreaming?.trigger?.idleMinutes ?? 20)) * 60_000;
        let idleMs = flags.force || requiredIdleMs === 0 ? 999_999_999 : null;
        if (!flags.force && requiredIdleMs > 0 && process.platform === 'win32') {
          idleMs = await getIdleMillisecondsAsync();
        }
        const res = await launchDreamingCycle({
          root,
          stateDb: stateConn.db,
          indexDb: indexConn.db,
          idleMs,
          wait: true,
          forceRun: Boolean(flags.force),
          source: flags.force ? 'manual' : 'scheduler',
          autoCollect: 'all',
          runtimeDir,
        });
        outJson(res);
        return 0;
      }
      throw new Error(`Unknown dream subcommand: ${sub} (use 'check' or 'run')`);
    }

    if (cmd === 'final') {
      const sub = pos[1] || 'check';
      const policy = loadPolicy(root, { runtimeDir });
      if (sub === 'radar') {
        const res = scanVaultStructuralAnomalies(stateConn.db, indexConn.db);
        outJson(res);
        return 0;
      }
      if (sub === 'seed-baseline') {
        const res = seedFinalLearningBaseline({ stateDb: stateConn.db, indexDb: indexConn.db });
        outJson(res);
        return res.ok ? 0 : 1;
      }
      if (sub === 'check') {
        const res = evaluateFinalLearningSchedule({
          root,
          stateDb: stateConn.db,
          indexDb: indexConn.db,
          policy,
          forceRun: Boolean(flags.force),
          runtimeDir,
        });
        outJson(res);
        return 0;
      }
      if (sub === 'run') {
        const s2 = resolveStage2Backend(policy, { explicitProfileId: flags.profile || null });
        if (!s2.autoDispatch || !s2.profileId) {
          outJson({ ok: false, status: 'unavailable', reason: s2.reason || 'final_learning_unavailable', stage2Backend: s2.backend });
          return 1;
        }
        const flProfile = loadProviderProfile(root, s2.profileId, { runtimeDir });
        if (!flProfile) {
          outJson({ ok: false, status: 'unavailable', reason: 'profile_missing', profile: s2.profileId, stage2Backend: s2.backend });
          return 1;
        }
        const sched = evaluateFinalLearningSchedule({
          root,
          stateDb: stateConn.db,
          indexDb: indexConn.db,
          policy,
          forceRun: Boolean(flags.force),
          runtimeDir,
        });
        const effSubtask = flags.subtask || sched.dueStage?.subtask || (policy.dreaming?.finalLearning?.periodicMode === 'scope_rotation' ? 'domain_distillation' : 'vault_atlas_synthesis');
        const res = await runAutomaticFinalLearningStage({
          root,
          stateDb: stateConn.db,
          indexDb: indexConn.db,
          profile: flProfile,
          subtask: effSubtask,
          domain: flags.domain || (flags.subtask ? null : (sched.dueStage?.domain ?? null)),
          project: flags.project || (flags.subtask ? null : (sched.dueStage?.project ?? null)),
          runId: flags['run-id'] || (flags.subtask ? null : (sched.dueStage?.runId ?? null)),
          maxTargets: Number(flags['max-targets']) || policy.dreaming?.finalLearning?.maxTargetsPerRun || 25,
          force: Boolean(flags.force),
          stageOverride: s2.stageOverride ?? null,
          origin: 'manual',
          policy,
          runtimeDir,
        });
        outJson(res);
        return res.ok ? 0 : 1;
      }
      throw new Error(`Unknown final subcommand: ${sub} (use 'check', 'radar', 'seed-baseline', or 'run')`);
    }

    throw new Error(`Unknown CLI command: '${cmd}'. Run 'ym help' for usage.`);
  } finally {
    try { stateConn.db.close(); } catch {}
    try { indexConn.db.close(); } catch {}
  }
}
