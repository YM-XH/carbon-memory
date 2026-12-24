import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout, sha256Canonical } from '../core/constants.mjs';
import { writeRecoverySnapshot } from '../storage/recovery.mjs';

export const STAGE1_LEARNING_MODES = Object.freeze([
  'classification',
  'prelearning',
  'formal_learning',
  'feedback_learning',
  'alias_backfill',
]);

export const STAGE2_LEARNING_MODES = Object.freeze([
  'sovereign_synthesis',
  'timeline_consolidation',
  'knowledge_distillation',
]);

export const LEARNING_MODES = Object.freeze([
  ...STAGE1_LEARNING_MODES,
  ...STAGE2_LEARNING_MODES,
]);

const SCHEDULER_ALLOWED_MODES = new Set([...LEARNING_MODES, 'final_learning']);

export function computeFailFingerprint(contentHash, errorCode, detail = '') {
  return sha256Canonical([String(contentHash ?? ''), String(errorCode ?? ''), String(detail ?? '').slice(0, 240)]);
}

export function isTaskOrphanedRunning(
  stateDb,
  taskRow,
  {
    activeInMemoryTaskIds = new Set(),
    activeDrainTaskId = null,
    leaseAcquiredByCaller = false,
    now = Date.now(),
    dreamStaleMs = 180_000,
    manualStaleMs = 900_000,
  } = {},
) {
  if (!stateDb || !taskRow || taskRow.status !== 'running') return false;
  const taskId = taskRow.task_id ?? taskRow.taskId ?? taskRow.id;
  if (!taskId) return false;
  if (activeInMemoryTaskIds.has(taskId) || activeDrainTaskId === taskId) return false;

  let lastActivityAt = Math.max(
    Number(taskRow.updated_at ?? taskRow.updatedAt ?? 0) || 0,
    Number(taskRow.created_at ?? taskRow.createdAt ?? 0) || 0,
  );
  try {
    const tRow = stateDb.prepare('SELECT MAX(updated_at) AS t FROM learning_targets WHERE task_id = ?').get(taskId);
    if (tRow?.t) lastActivityAt = Math.max(lastActivityAt, Number(tRow.t));
  } catch {}
  try {
    const opRow = stateDb
      .prepare('SELECT MAX(updated_at) AS t FROM usage_operations WHERE task_id = ? OR task_id LIKE ?')
      .get(taskId, `${taskId}:%`);
    if (opRow?.t) lastActivityAt = Math.max(lastActivityAt, Number(opRow.t));
  } catch {}

  if (taskRow.origin === 'dream' || taskRow.origin === 'drain') {
    if (leaseAcquiredByCaller === true) return true;
    try {
      const liveLease = stateDb
        .prepare("SELECT 1 FROM leases WHERE lease_scope = 'dreaming:auto' AND expires_at > ? LIMIT 1")
        .get(now);
      if (liveLease) return false;
    } catch {}
    return (now - lastActivityAt) >= dreamStaleMs;
  }

  try {
    const liveLease = stateDb.prepare('SELECT 1 FROM leases WHERE expires_at > ? LIMIT 1').get(now);
    if (liveLease) return false;
  } catch {}
  return (now - lastActivityAt) >= manualStaleMs;
}

export function reapOrphanedRunningTasks(stateDb, opts = {}) {
  if (!stateDb) return [];
  const now = opts.now ?? Date.now();
  const reaped = [];
  const rows = stateDb.prepare("SELECT * FROM learning_tasks WHERE status = 'running'").all();
  for (const row of rows) {
    if (!isTaskOrphanedRunning(stateDb, row, { ...opts, now })) continue;
    const holdCount = stateDb.prepare(`
      SELECT COUNT(*) AS c
      FROM usage_operations uo
      JOIN usage_attempts ua ON ua.operation_id = uo.operation_id
      WHERE (uo.task_id = ? OR uo.task_id LIKE ?) AND ua.lifecycle_state = 'dispatched_unconfirmed'
    `).get(row.task_id, `${row.task_id}:%`).c;

    if (holdCount > 0) {
      const upd = stateDb.prepare(
        "UPDATE learning_tasks SET status = 'unconfirmed_hold', last_error = 'ORPHANED_PROCESS_UNCONFIRMED_HOLD', updated_at = ? WHERE task_id = ? AND status = 'running'",
      ).run(now, row.task_id);
      if (upd.changes > 0) {
        reaped.push({ taskId: row.task_id, prevStatus: 'running', nextStatus: 'unconfirmed_hold' });
      }
    } else {
      const completed = stateDb
        .prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'")
        .get(row.task_id).c;
      const nextStatus = completed > 0 ? 'partial' : 'interrupted';
      const upd = stateDb.prepare(
        "UPDATE learning_tasks SET status = ?, last_error = 'ORPHANED_AFTER_RESTART', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE task_id = ? AND status = 'running'",
      ).run(nextStatus, now, now, row.task_id);
      if (upd.changes > 0) {
        reaped.push({ taskId: row.task_id, prevStatus: 'running', nextStatus });
      }
    }
  }

  // Reconcile zombie unconfirmed_hold tasks whose usage_attempts are ALL resolved (zero dispatched_unconfirmed left).
  // Require >= 1 recorded attempt so synthetic tests without usage_attempts are left untouched.
  const holdTasks = stateDb.prepare("SELECT task_id FROM learning_tasks WHERE status = 'unconfirmed_hold'").all();
  for (const hRow of holdTasks) {
    const counts = stateDb.prepare(`
      SELECT
        COUNT(*) AS total_attempts,
        SUM(CASE WHEN ua.lifecycle_state = 'dispatched_unconfirmed' THEN 1 ELSE 0 END) AS active_holds
      FROM usage_operations uo
      JOIN usage_attempts ua ON ua.operation_id = uo.operation_id
      WHERE uo.task_id = ? OR uo.task_id LIKE ?
    `).get(hRow.task_id, `${hRow.task_id}:%`);
    const totalAttempts = Number(counts?.total_attempts ?? 0);
    const activeHolds = Number(counts?.active_holds ?? 0);
    if (totalAttempts > 0 && activeHolds === 0) {
      stateDb.prepare(
        "UPDATE learning_targets SET status = 'blocked', error_detail = 'ZOMBIE_HOLD_RECONCILED', updated_at = ? WHERE task_id = ? AND status = 'unconfirmed_hold'",
      ).run(now, hRow.task_id);
      const completed = stateDb
        .prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'")
        .get(hRow.task_id).c;
      const nextStatus = completed > 0 ? 'partial' : 'blocked';
      const upd = stateDb.prepare(
        "UPDATE learning_tasks SET status = ?, last_error = COALESCE(last_error, 'ZOMBIE_HOLD_RECONCILED'), ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE task_id = ? AND status = 'unconfirmed_hold'",
      ).run(nextStatus, now, now, hRow.task_id);
      if (upd.changes > 0) {
        reaped.push({ taskId: hRow.task_id, prevStatus: 'unconfirmed_hold', nextStatus, reason: 'ZOMBIE_HOLD_RECONCILED' });
      }
    }
  }
  return reaped;
}

// Unified 6-Mode Scheduler: SPLIT_TARGETS bisection, bad-item fail_fingerprint isolation,
// deferred_gaps deduplication & event wakeup, preknowledge anti-resurrection retirement (Spec §4.2.3 & §4.2.4)
export class LearningScheduler {
  constructor({ root, stateDb, indexDb, host, runtimeDir, maxRepeatedFailFingerprint = 3 } = {}) {
    this.root = root;
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.host = host;
    this.runtimeDir = runtimeDir;
    this.maxRepeatedFailFingerprint = maxRepeatedFailFingerprint;
  }

  createTask({
    taskId: explicitTaskId = null,
    mode,
    origin = 'manual',
    profileId = null,
    includeMemoryContext = true,
    runId = null,
    purpose = null,
    subtask = null,
    scope = null,
    modelVersion = null,
    policyEpoch = null,
    targets = [],
    atomicClaim = false,
    initialStatus = 'running',
    now = Date.now(),
  }) {
    if (!SCHEDULER_ALLOWED_MODES.has(mode)) {
      throw new Error(`Unsupported learning mode '${mode}'. Must be one of: ${[...SCHEDULER_ALLOWED_MODES].join(', ')}`);
    }
    const taskId = explicitTaskId || `task-${now}-${crypto.randomBytes(4).toString('hex')}`;
    const effStatus = initialStatus === 'queued' ? 'queued' : 'running';
    this.stateDb.exec('BEGIN IMMEDIATE');
    try {
      let claimedTargets = targets;
      if (atomicClaim && targets.length > 0) {
        const activeClaims = new Set(
          this.stateDb.prepare(`
            SELECT lt.target_id, lt.target_version
            FROM learning_targets lt
            JOIN learning_tasks t ON t.task_id = lt.task_id
            WHERE t.mode = ?
              AND ((t.status IN ('queued', 'running') AND lt.status IN ('pending', 'running'))
                OR (t.status = 'unconfirmed_hold' AND lt.status = 'unconfirmed_hold'))
          `).all(mode).map((r) => `${r.target_id}:${r.target_version ?? ''}`),
        );
        claimedTargets = targets.filter((t) => !activeClaims.has(`${t.id}:${t.version ?? ''}`));
        if (claimedTargets.length === 0) {
          this.stateDb.exec('ROLLBACK');
          return null;
        }
      }

      this.stateDb.prepare(`
        INSERT INTO learning_tasks (
          task_id, run_id, purpose, subtask, scope_json, model_version, policy_epoch,
          mode, origin, profile_id, include_memory_context, status,
          memory_ops_json, applied_requests_json, last_error, created_at, updated_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', NULL, ?, ?, NULL)
      `).run(
        taskId, runId, purpose, subtask, scope ? JSON.stringify(scope) : null, modelVersion, policyEpoch,
        mode, origin, profileId, includeMemoryContext ? 1 : 0, effStatus, now, now,
      );

      const insTarget = this.stateDb.prepare(`
        INSERT INTO learning_targets (
          task_id, target_id, target_kind, target_version, ordinal, status, outcome, receipt_id, error_detail, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?)
      `);
      claimedTargets.forEach((t, idx) => {
        insTarget.run(taskId, t.id, t.kind ?? 'corpus', t.version ?? null, idx, now);
      });
      this.stateDb.exec('COMMIT');
    } catch (err) {
      try { this.stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return taskId;
  }

  _checkFormalPrelearningGate(taskRow) {
    if (!taskRow || taskRow.mode !== 'formal_learning' || !taskRow.run_id) {
      return { allowed: true };
    }
    let scope = {};
    try { scope = taskRow.scope_json ? JSON.parse(taskRow.scope_json) : {}; } catch {}
    if (scope?.allowSkipPrelearning === true) {
      return { allowed: true };
    }
    const preTask = this.stateDb.prepare(`
      SELECT task_id, status FROM learning_tasks
      WHERE run_id = ? AND mode = 'prelearning'
      ORDER BY created_at DESC LIMIT 1
    `).get(taskRow.run_id);
    if (!preTask) return { allowed: true };
    if (preTask.status === 'queued' || preTask.status === 'running') {
      return { allowed: false, reason: 'waiting_for_prelearning', preTaskId: preTask.task_id };
    }
    if (preTask.status === 'cancelled') {
      return { allowed: false, reason: 'prelearning_cancelled', preTaskId: preTask.task_id };
    }
    if (preTask.status !== 'completed' && preTask.status !== 'partial') {
      return { allowed: false, reason: `prelearning_not_ready:${preTask.status}`, preTaskId: preTask.task_id };
    }
    return { allowed: true };
  }

  claimQueuedTask(taskId, { now = Date.now() } = {}) {
    if (!taskId) return { claimed: false, reason: 'missing_task_id' };
    this.stateDb.exec('BEGIN IMMEDIATE');
    try {
      const row = this.stateDb.prepare('SELECT * FROM learning_tasks WHERE task_id = ?').get(taskId);
      if (!row || row.status !== 'queued') {
        this.stateDb.exec('ROLLBACK');
        return { claimed: false, reason: row ? `not_queued:${row.status}` : 'not_found' };
      }
      const gate = this._checkFormalPrelearningGate(row);
      if (!gate.allowed) {
        this.stateDb.exec('ROLLBACK');
        return { claimed: false, reason: gate.reason, preTaskId: gate.preTaskId ?? null };
      }
      const upd = this.stateDb.prepare(
        "UPDATE learning_tasks SET status = 'running', updated_at = ? WHERE task_id = ? AND status = 'queued'",
      ).run(now, taskId);
      this.stateDb.exec('COMMIT');
      return { claimed: upd.changes === 1, task: { ...row, status: 'running' } };
    } catch (err) {
      try { this.stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  listExecutableQueuedTasks({ limit = 10 } = {}) {
    const rows = this.stateDb.prepare(`
      SELECT * FROM learning_tasks
      WHERE status = 'queued'
      ORDER BY CASE mode WHEN 'prelearning' THEN 0 ELSE 1 END, created_at ASC
      LIMIT ?
    `).all(Math.max(1, limit * 4));
    const executable = [];
    for (const row of rows) {
      const gate = this._checkFormalPrelearningGate(row);
      if (!gate.allowed) continue;
      executable.push(row);
      if (executable.length >= Math.max(1, limit)) break;
    }
    return executable;
  }

  // Record a target failure with fail_fingerprint deduplication & bad-item isolation (Spec §4.2.4)
  recordTargetFailure({ taskId, targetId, targetKind = 'corpus', contentHash = '', errorCode, detail = '', now = Date.now() }) {
    const fp = computeFailFingerprint(contentHash, errorCode, detail);
    let nextStatus = 'retry_wait';
    let isolated = false;

    if (targetKind === 'corpus') {
      const prev = this.stateDb.prepare('SELECT fail_fingerprint, attempts FROM corpus_progress WHERE corpus_id = ?').get(targetId);
      const repeatedAttempts = prev && prev.fail_fingerprint === fp ? (prev.attempts ?? 0) + 1 : 1;
      if (repeatedAttempts >= this.maxRepeatedFailFingerprint) {
        nextStatus = 'blocked';
        isolated = true;
      }
      const nextRetryAt = nextStatus === 'retry_wait' ? now + Math.min(3_600_000, 60_000 * (2 ** (repeatedAttempts - 1))) : null;
      this.stateDb.prepare(`
        UPDATE corpus_progress
        SET learn_status = ?, fail_fingerprint = ?, attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
        WHERE corpus_id = ?
      `).run(nextStatus, fp, repeatedAttempts, nextRetryAt, `${errorCode}: ${detail}`.slice(0, 500), now, targetId);
    } else if (targetKind === 'feedback') {
      const prev = this.stateDb.prepare('SELECT attempts FROM feedback_jobs WHERE event_id = ?').get(targetId);
      const attempts = (prev?.attempts ?? 0) + 1;
      if (attempts >= this.maxRepeatedFailFingerprint) {
        nextStatus = 'blocked';
        isolated = true;
      }
      this.stateDb.prepare(`
        UPDATE feedback_jobs
        SET status = ?, attempts = ?, last_error = ?, updated_at = ?
        WHERE event_id = ?
      `).run(nextStatus, attempts, `${errorCode}: ${detail}`.slice(0, 500), now, targetId);
    }

    if (taskId) {
      this.stateDb.prepare(`
        UPDATE learning_targets
        SET status = ?, error_detail = ?, updated_at = ?
        WHERE task_id = ? AND target_id = ?
      `).run(isolated ? 'isolated' : nextStatus, `${errorCode}: ${detail}`.slice(0, 500), now, taskId, targetId);
    }

    return { targetId, failFingerprint: fp, status: nextStatus, isolated };
  }

  // Execute batch with SPLIT_TARGETS bisection across ALL 6 modes (including consolidation!) & bad-item isolation!
  async executeBatchWithIsolation({ taskId, mode, targets, runBatchFn, finalizeTask = true, now = Date.now() }) {
    if (!LEARNING_MODES.includes(mode)) throw new Error(`Invalid mode: ${mode}`);
    if (targets.length === 0) return { succeeded: [], isolated: [], held: [], cancelled: false };

    const succeeded = [];
    const isolated = [];
    const held = [];
    const budgetHeld = [];
    let lastHoldError = null;
    let cancelled = false;

    const runSlice = async (slice) => {
      try {
        const res = await runBatchFn(slice);
        if (res?.status === 'cancelled') {
          cancelled = true;
          return;
        }
        if (res?.status === 'unconfirmed_hold') {
          for (const t of slice) {
            this.stateDb.prepare("UPDATE learning_targets SET status = 'unconfirmed_hold', updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(now, taskId, t.id);
            held.push(t.id);
          }
          return;
        }
        if (res?.status === 'blocked') {
          lastHoldError = `${res.errorCode || res.code || 'PROVIDER_BLOCKED'}: ${res.message || 'Provider blocked'}`;
          for (const t of slice) {
            this.stateDb.prepare("UPDATE learning_targets SET status = 'pending', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(lastHoldError.slice(0, 400), now, taskId, t.id);
            budgetHeld.push(t.id);
          }
          return;
        }
        // Non-throwing learner failures (e.g. INVALID_OUTPUT / MAX_TURNS_EXCEEDED) MUST enter bisection & isolation!
        if (res?.status === 'failed' || res?.ok === false) {
          throw Object.assign(
            new Error(res?.lastError?.message || res?.message || `Batch failed (${res?.code || 'LEARNER_FAILED'})`),
            { code: res?.code || 'LEARNER_FAILED' },
          );
        }
        const outcomesById = res?.targetOutcomes && typeof res.targetOutcomes === 'object' ? res.targetOutcomes : null;
        for (const t of slice) {
          const outcome = outcomesById?.[t.id] ?? 'contributed';
          this.stateDb.prepare(
            "UPDATE learning_targets SET status = 'completed', outcome = ?, receipt_id = COALESCE(receipt_id, ?), updated_at = ? WHERE task_id = ? AND target_id = ?",
          ).run(outcome, res?.receiptId ?? null, now, taskId, t.id);
          succeeded.push(t.id);
        }
      } catch (err) {
        if (err?.code === 'CANCELLED') {
          cancelled = true;
          return;
        }
        // Hard stop on unconfirmed hold, budget exhausted/exceeded, or missing credential — never bisect/penalize innocent targets!
        if (err?.code === 'UNCONFIRMED_HOLD') {
          for (const t of slice) {
            this.stateDb.prepare("UPDATE learning_targets SET status = 'unconfirmed_hold', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(err.message, now, taskId, t.id);
            held.push(t.id);
          }
          return;
        }
        if (
          err?.code === 'BUDGET_EXCEEDED' ||
          err?.code === 'BUDGET_EXHAUSTED' ||
          err?.code === 'CREDENTIAL_MISSING' ||
          err?.code === 'CREDENTIAL_ERROR' ||
          err?.code === 'HTTP_402_INSUFFICIENT_BALANCE' ||
          err?.code === 'HTTP_401' ||
          err?.code === 'HTTP_403'
        ) {
          lastHoldError = `${err.code}: ${err.message}`;
          for (const t of slice) {
            this.stateDb.prepare("UPDATE learning_targets SET status = 'pending', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(lastHoldError.slice(0, 400), now, taskId, t.id);
            budgetHeld.push(t.id);
          }
          return;
        }
        if (err?.code === 'SOURCE_VERSION_STALE') {
          for (const t of slice) {
            this.stateDb.prepare("UPDATE learning_targets SET status = 'stale', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(err.message.slice(0, 400), now, taskId, t.id);
            isolated.push(t.id);
          }
          return;
        }
        // If error identifies a specific bad target, isolate ONLY that target and immediately advance the healthy ones!
        if (err?.badTargetId && slice.length > 1) {
          const bad = slice.find((t) => t.id === err.badTargetId);
          const rest = slice.filter((t) => t.id !== err.badTargetId);
          if (bad) {
            this.recordTargetFailure({
              taskId, targetId: bad.id, targetKind: bad.kind ?? 'corpus',
              contentHash: bad.version ?? '', errorCode: err.code ?? 'BAD_TARGET', detail: err.message, now,
            });
            this.stateDb.prepare("UPDATE learning_targets SET status = 'isolated', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
              .run(err.message, now, taskId, bad.id);
            isolated.push(bad.id);
          }
          if (rest.length > 0) await runSlice(rest);
          return;
        }

        // SPLIT_TARGETS bisection (works uniformly across ALL 6 modes including consolidation!)
        if (slice.length > 1) {
          const mid = Math.ceil(slice.length / 2);
          await runSlice(slice.slice(0, mid));
          await runSlice(slice.slice(mid));
          return;
        }

        // Single failing target -> isolate cleanly
        const only = slice[0];
        this.recordTargetFailure({
          taskId, targetId: only.id, targetKind: only.kind ?? 'corpus',
          contentHash: only.version ?? '', errorCode: err?.code ?? 'BATCH_ITEM_ERROR', detail: err?.message ?? String(err), now,
        });
        this.stateDb.prepare("UPDATE learning_targets SET status = 'isolated', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
          .run(err?.message ?? String(err), now, taskId, only.id);
        isolated.push(only.id);
      }
    };

    await runSlice(targets);

    const finalTaskStatus = cancelled
      ? 'cancelled'
      : held.length > 0
        ? 'unconfirmed_hold'
        : budgetHeld.length > 0
          ? (succeeded.length > 0 ? 'partial' : 'blocked')
          : succeeded.length > 0
            ? 'completed'
            : 'failed';
    if (finalizeTask) {
      this.stateDb.prepare('UPDATE learning_tasks SET status = ?, last_error = COALESCE(?, last_error), updated_at = ?, ended_at = ? WHERE task_id = ?')
        .run(finalTaskStatus, lastHoldError, Date.now(), Date.now(), taskId);
    }

    return { taskId, mode, status: finalTaskStatus, succeeded, isolated, held, budgetHeld, lastHoldError, cancelled };
  }

  // Record insufficient_evidence into deferred_gaps (deduplicated: 100 identical sightings -> 1 row with occurrence_count=100!)
  recordDeferredGap({
    projectKey,
    targetKind = 'corpus',
    targetId,
    targetVersion,
    relatedEntryId = null,
    relatedClaimId = null,
    missingCondition,
    wakeTerms = [],
    now = Date.now(),
  }) {
    const gapKey = sha256Canonical([projectKey, relatedEntryId ?? '', missingCondition.trim().toLowerCase()]);
    const existing = this.stateDb.prepare('SELECT * FROM deferred_gaps WHERE gap_key = ?').get(gapKey);
    if (existing) {
      const mergedTerms = [...new Set([...JSON.parse(existing.wake_terms_json || '[]'), ...wakeTerms])];
      this.stateDb.prepare(`
        UPDATE deferred_gaps
        SET occurrence_count = occurrence_count + 1, wake_terms_json = ?, updated_at = ?
        WHERE gap_key = ?
      `).run(JSON.stringify(mergedTerms), now, gapKey);
      return { gapKey, deduplicated: true, occurrenceCount: existing.occurrence_count + 1 };
    }
    this.stateDb.prepare(`
      INSERT INTO deferred_gaps (
        gap_key, project_key, target_kind, target_id, target_version,
        related_entry_id, related_claim_id, missing_condition, wake_terms_json,
        status, occurrence_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', 1, ?, ?)
    `).run(
      gapKey, projectKey, targetKind, targetId, targetVersion,
      relatedEntryId, relatedClaimId, missingCondition, JSON.stringify([...new Set(wakeTerms)]), now, now,
    );
    if (targetKind === 'corpus') {
      this.stateDb.prepare("UPDATE corpus_progress SET learn_status = 'insufficient_evidence', learn_outcome = 'insufficient_evidence', updated_at = ? WHERE corpus_id = ?")
        .run(now, targetId);
    }
    return { gapKey, deduplicated: false, occurrenceCount: 1 };
  }

  // Event-driven wakeup: ONLY reopen deferred_gaps matching new text/terms or changed relatedEntryId!
  wakeDeferredGaps({ projectKey = null, relatedEntryId = null, incomingText = '', now = Date.now() }) {
    const waiting = this.stateDb.prepare("SELECT * FROM deferred_gaps WHERE status = 'waiting'").all();
    const lowerText = String(incomingText ?? '').toLowerCase();
    const woken = [];
    for (const g of waiting) {
      if (projectKey && g.project_key !== projectKey && g.project_key !== 'unassigned') continue;
      const entryMatch = Boolean(relatedEntryId && g.related_entry_id === relatedEntryId);
      const terms = JSON.parse(g.wake_terms_json || '[]');
      const termMatch = terms.some((t) => t && lowerText.includes(String(t).toLowerCase()));
      if (entryMatch || termMatch) {
        this.stateDb.prepare("UPDATE deferred_gaps SET status = 'woken', updated_at = ? WHERE gap_key = ?").run(now, g.gap_key);
        if (g.target_kind === 'corpus') {
          this.stateDb.prepare("UPDATE corpus_progress SET learn_status = 'pending', updated_at = ? WHERE corpus_id = ? AND learn_status = 'insufficient_evidence'")
            .run(now, g.target_id);
        }
        woken.push(g.gap_key);
      }
    }
    return woken;
  }

  // Preknowledge lifecycle (v0.16 §7.1 / R2 / T03 / T15):
  // - Run-scoped source_hashes + scope_hash freezing
  // - Local blocked gap tracking without shrinking denominator
  // - Sandbox sealing (`sealed_at`)
  // - Receipt-verified retirement ONLY against THIS runId's formal_learning receipts!
  registerPreknowledgeRun({ runId, taskId = null, sourceHashes = {}, scopeHash = null, now = Date.now() }) {
    const existing = this.stateDb.prepare('SELECT status, source_hashes_json, scope_hash FROM preknowledge_runs WHERE run_id = ?').get(runId);
    // Anti-resurrection guard (Spec §4.2.3): NEVER re-activate a retired or purged preknowledge run!
    if (existing && (existing.status === 'retired' || existing.status === 'purged')) {
      return { registered: false, status: existing.status, reason: 'ANTI_RESURRECTION_TERMINAL' };
    }
    // F07: NEVER shrink or overwrite an already-frozen non-empty active run's source_hashes/gaps/sealed_at!
    if (existing && existing.status === 'active') {
      let existingHashes = {};
      try { existingHashes = JSON.parse(existing.source_hashes_json || '{}') ?? {}; } catch {}
      if (Object.keys(existingHashes).length > 0) {
        return {
          registered: false,
          alreadyExists: true,
          status: existing.status,
          scopeHash: existing.scope_hash,
        };
      }
    }
    const effScopeHash = scopeHash ?? sha256Canonical(sourceHashes);
    this.stateDb.prepare(`
      INSERT OR REPLACE INTO preknowledge_runs(run_id, task_id, status, source_hashes_json, scope_hash, sealed_at, coverage_json, gaps_json, created_at, retired_at, purged_at)
      VALUES (?, ?, 'active', ?, ?, NULL, NULL, '[]', ?, NULL, NULL)
    `).run(runId, taskId, JSON.stringify(sourceHashes), effScopeHash, now);
    return { registered: true, status: 'active', scopeHash: effScopeHash };
  }

  markPreknowledgeTargetBlocked({ runId, taskId = null, targetId, targetVersion, reason, affectedScope = {}, preserveCorpusProgress = false, now = Date.now() }) {
    const run = this.stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(runId);
    if (!run) throw new Error(`preknowledge run '${runId}' not found.`);
    const gaps = run.gaps_json ? JSON.parse(run.gaps_json) : [];
    const idx = gaps.findIndex((g) => g.targetId === targetId && g.targetVersion === targetVersion);
    const gapRec = {
      targetId,
      targetVersion,
      status: 'blocked',
      reason: String(reason ?? 'material_unavailable'),
      affectedScope,
      taskId,
      updatedAt: now,
    };
    if (idx >= 0) gaps[idx] = gapRec;
    else gaps.push(gapRec);
    this.stateDb.prepare('UPDATE preknowledge_runs SET gaps_json = ? WHERE run_id = ?')
      .run(JSON.stringify(gaps), runId);
    if (taskId) {
      this.stateDb.prepare("UPDATE learning_targets SET status = 'blocked', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
        .run(String(reason ?? 'material_unavailable').slice(0, 400), now, taskId, targetId);
    }
    if (!preserveCorpusProgress) {
      this.stateDb.prepare("UPDATE corpus_progress SET learn_status = 'blocked', last_error = ?, updated_at = ? WHERE corpus_id = ? AND content_hash = ? AND learn_status IN ('pending', 'retry_wait')")
        .run(String(reason ?? 'material_unavailable').slice(0, 400), now, targetId, targetVersion ?? '');
    }
    return { ok: true, runId, targetId, targetVersion, status: 'blocked', gapCount: gaps.length };
  }

  sealPreknowledgeRun(runId, { coverage = null, now = Date.now() } = {}) {
    const run = this.stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(runId);
    if (!run) throw new Error(`preknowledge run '${runId}' not found.`);
    if (run.sealed_at) return { ok: true, runId, sealedAt: run.sealed_at, alreadySealed: true };
    const sourceHashes = JSON.parse(run.source_hashes_json || '{}');
    const gaps = run.gaps_json ? JSON.parse(run.gaps_json) : [];
    const effCoverage = coverage ?? {
      totalFrozen: Object.keys(sourceHashes).length,
      blockedCount: gaps.filter((g) => g.status === 'blocked').length,
      sealedAt: now,
    };
    this.stateDb.prepare('UPDATE preknowledge_runs SET sealed_at = ?, coverage_json = ? WHERE run_id = ?')
      .run(now, JSON.stringify(effCoverage), runId);
    return { ok: true, runId, sealedAt: now, coverage: effCoverage, gaps };
  }

  createBackfillTaskForBlockedTarget({ runId, originalTaskId = null, targetId, targetVersion, mode = 'formal_learning', profileId = null, now = Date.now() }) {
    const run = this.stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(runId);
    if (!run) throw new Error(`preknowledge run '${runId}' not found.`);
    const sourceHashes = JSON.parse(run.source_hashes_json || '{}');
    if (Object.hasOwn(sourceHashes, targetId) && sourceHashes[targetId] !== targetVersion) {
      const err = new Error(`BACKFILL_VERSION_MISMATCH: expected frozen version ${sourceHashes[targetId]} for '${targetId}', got ${targetVersion}.`);
      err.code = 'BACKFILL_VERSION_MISMATCH';
      throw err;
    }
    return this.createTask({
      mode,
      origin: 'manual',
      profileId,
      runId,
      purpose: 'relearn',
      subtask: 'blocked_backfill',
      scope: { backfillOf: { runId, originalTaskId, targetId, targetVersion } },
      targets: [{ id: targetId, kind: 'corpus', version: targetVersion }],
      now,
    });
  }

  getRunProgressSummary(runId) {
    const run = this.stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(runId);
    if (!run) return null;
    const sourceHashes = JSON.parse(run.source_hashes_json || '{}');
    const entries = Object.entries(sourceHashes);
    const gaps = run.gaps_json ? JSON.parse(run.gaps_json) : [];
    const blockedIds = new Set(gaps.filter((g) => g.status === 'blocked').map((g) => g.targetId));

    const formalCompleted = new Set(
      this.stateDb.prepare(`
        SELECT lt.target_id, lt.target_version
        FROM learning_targets lt
        JOIN learning_tasks t ON t.task_id = lt.task_id
        JOIN learning_receipts r ON r.receipt_id = lt.receipt_id
        WHERE t.run_id = ?
          AND t.mode = 'formal_learning'
          AND lt.status = 'completed'
          AND lt.outcome IN ('contributed', 'no_change', 'insufficient_evidence')
          AND lt.receipt_id IS NOT NULL
      `).all(runId).map((r) => `${r.target_id}::${r.target_version ?? ''}`),
    );

    let completedTargets = 0;
    let blockedTargets = 0;
    const pendingIds = [];
    for (const [corpusId, expectedHash] of entries) {
      if (formalCompleted.has(`${corpusId}::${expectedHash}`)) {
        completedTargets++;
        blockedIds.delete(corpusId);
      } else if (blockedIds.has(corpusId)) {
        blockedTargets++;
        pendingIds.push(corpusId);
      } else {
        pendingIds.push(corpusId);
      }
    }
    return {
      runId,
      status: run.status,
      sealed: Boolean(run.sealed_at),
      sealedAt: run.sealed_at ?? null,
      totalTargets: entries.length,
      completedTargets,
      blockedTargets,
      pendingTargets: entries.length - completedTargets,
      pendingIds,
    };
  }

  retirePreknowledgeRunIfComplete(runId, { now = Date.now() } = {}) {
    const run = this.stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(runId);
    if (!run || run.status !== 'active') return { retired: false, status: run?.status ?? 'not_found' };
    const summary = this.getRunProgressSummary(runId);
    if (!summary || summary.totalTargets === 0) return { retired: false, reason: 'empty_sources' };
    if (summary.completedTargets < summary.totalTargets) {
      return {
        retired: false,
        pendingCorpusId: summary.pendingIds[0] ?? null,
        totalTargets: summary.totalTargets,
        completedTargets: summary.completedTargets,
        blockedTargets: summary.blockedTargets,
      };
    }

    // Ensure no active main entry or pending review_case still dangles directly to pre:<runId>
    if (this.indexDb) {
      const spaceRef = `pre:${runId}`;
      try {
        const dangling = this.indexDb.prepare(
          "SELECT id FROM entries WHERE space = 'main' AND lifecycle = 'active' AND basis_json LIKE ? LIMIT 1",
        ).get(`%"space":"${spaceRef}"%`);
        if (dangling) {
          return { retired: false, reason: 'DANGLING_PREKNOWLEDGE_BASIS', danglingEntryId: dangling.id };
        }
      } catch {}
    }

    // 1. Mark retired and immediately capture recovery snapshot BEFORE purging!
    this.stateDb.prepare("UPDATE preknowledge_runs SET status = 'retired', retired_at = ? WHERE run_id = ?").run(now, runId);
    writeRecoverySnapshot(this.root, this.stateDb, { reason: `retire_preknowledge:${runId}`, host: this.host, runtimeDir: this.runtimeDir });

    // 2. Physically purge ONLY THIS run's preknowledge entries & runtime files and mark 'purged'
    if (this.indexDb) {
      this.indexDb.prepare("DELETE FROM entries WHERE space = ? AND publication = 'preknowledge'").run(`pre:${runId}`);
      this.indexDb.prepare('DELETE FROM entry_claims WHERE space = ?').run(`pre:${runId}`);
    }
    try {
      const layout = resolveLayout(this.root, { host: this.host, runtimeDir: this.runtimeDir });
      const safeDir = `pre:${runId}`.replace(/[^A-Za-z0-9._-]+/g, '_');
      fs.rmSync(path.join(layout.preknowledgeDir, safeDir), { recursive: true, force: true });
    } catch {}
    this.stateDb.prepare("UPDATE preknowledge_runs SET status = 'purged', purged_at = ? WHERE run_id = ?").run(now, runId);
    return { retired: true, status: 'purged', runId, totalTargets: summary.totalTargets, completedTargets: summary.completedTargets };
  }
}
