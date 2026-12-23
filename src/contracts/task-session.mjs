import crypto from 'node:crypto';

export function mergeRanges(ranges) {
  if (!ranges || ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged.at(-1);
    if (cur.start <= last.end) {
      last.end = Math.max(last.end, cur.end);
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

export function computeCoverage(ranges, totalCodePoints) {
  if (!Number.isInteger(totalCodePoints) || totalCodePoints <= 0) {
    return { covered: 0, total: 0, ratio: 1, complete: true };
  }
  const merged = mergeRanges(ranges);
  let covered = 0;
  for (const r of merged) {
    const s = Math.max(0, Math.min(totalCodePoints, r.start));
    const e = Math.max(s, Math.min(totalCodePoints, r.end));
    covered += e - s;
  }
  return {
    covered,
    total: totalCodePoints,
    ratio: covered / totalCodePoints,
    complete: covered >= totalCodePoints,
  };
}

export class TaskSessionManager {
  constructor(stateDb) {
    this.db = stateDb;
  }

  ensureTask(taskId = null, { mode = 'work', conditions = {}, refPrefix = '', platform = null, hostInstance = null, sessionId = null, turnId = null, now = Date.now() } = {}) {
    const id = taskId && String(taskId).trim() ? String(taskId).trim() : `${mode}-${crypto.randomUUID()}`;
    const resolvedSessionId = (typeof sessionId === 'string' && sessionId.trim() && !sessionId.startsWith('work-'))
      ? sessionId.trim()
      : null;
    const sessionStatus = resolvedSessionId ? 'linked' : 'session_unknown';
    const existing = this.db.prepare('SELECT * FROM work_tasks WHERE task_id = ?').get(id);
    if (existing) {
      const prevConds = JSON.parse(existing.conditions_json || '{}');
      const hasNewConds = conditions && typeof conditions === 'object' && Object.keys(conditions).length > 0;
      const mergedConds = hasNewConds ? { ...prevConds, ...conditions } : prevConds;
      if (hasNewConds) {
        this.db.prepare('UPDATE work_tasks SET conditions_json = ?, updated_at = ? WHERE task_id = ?').run(JSON.stringify(mergedConds), now, id);
      } else {
        this.db.prepare('UPDATE work_tasks SET updated_at = ? WHERE task_id = ?').run(now, id);
      }
      if (resolvedSessionId && !existing.session_id) {
        try {
          this.db.prepare('UPDATE work_tasks SET platform = COALESCE(?, platform), host_instance = COALESCE(?, host_instance), session_id = ?, turn_id = COALESCE(?, turn_id), session_status = ? WHERE task_id = ?')
            .run(platform, hostInstance, resolvedSessionId, turnId, 'linked', id);
        } catch {}
      }
      return {
        taskId: existing.task_id,
        mode: existing.mode,
        conditions: mergedConds,
        sessionId: existing.session_id ?? resolvedSessionId,
        sessionStatus: (existing.session_id ?? resolvedSessionId) ? 'linked' : 'session_unknown',
        nextRefs: JSON.parse(existing.next_refs_json || '{}'),
      };
    }
    const cleanPrefix = typeof refPrefix === 'string' ? refPrefix.trim() : '';
    const nextRefs = cleanPrefix ? { M: 1, C: 1, F: 1, P: 1, _prefix: cleanPrefix } : { M: 1, C: 1, F: 1, P: 1 };
    try {
      this.db.prepare(`
        INSERT INTO work_tasks(task_id, mode, platform, host_instance, session_id, turn_id, session_status, conditions_json, next_refs_json, projections_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
      `).run(id, mode, platform, hostInstance, resolvedSessionId, turnId, sessionStatus, JSON.stringify(conditions ?? {}), JSON.stringify(nextRefs), now, now);
    } catch {
      this.db.prepare(`
        INSERT INTO work_tasks(task_id, mode, conditions_json, next_refs_json, projections_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, '{}', ?, ?)
      `).run(id, mode, JSON.stringify(conditions ?? {}), JSON.stringify(nextRefs), now, now);
    }
    return { taskId: id, mode, conditions: conditions ?? {}, sessionId: resolvedSessionId, sessionStatus, nextRefs };
  }

  bindRef(taskId, { space = 'main', id, version, deliveredLevel = 'located', bodyTotal = null, boundMeta = null }) {
    const task = this.ensureTask(taskId);
    const existing = this.db
      .prepare('SELECT * FROM task_refs WHERE task_id = ? AND space = ? AND target_id = ? AND target_version = ?')
      .get(task.taskId, space, id, version);
    if (existing) {
      const levelRank = { located: 1, metadata: 2, partial_body: 3, full_body: 4 };
      if ((levelRank[deliveredLevel] ?? 0) > (levelRank[existing.delivered_level] ?? 0)) {
        this.db.prepare('UPDATE task_refs SET delivered_level = ?, body_total = COALESCE(?, body_total) WHERE task_id = ? AND short_ref = ?')
          .run(deliveredLevel, bodyTotal, task.taskId, existing.short_ref);
      }
      return existing.short_ref;
    }

    const prefix = space === 'corpus'
      ? 'C'
      : space === 'feedback'
        ? 'F'
        : String(space).startsWith('pre:')
          ? 'P'
          : 'M';
    const nextRefs = { ...task.nextRefs };
    const num = nextRefs[prefix] ?? 1;
    nextRefs[prefix] = num + 1;
    const scopePrefix = typeof nextRefs._prefix === 'string' ? nextRefs._prefix : '';
    const shortRef = `${scopePrefix}${prefix}${num}`;

    this.db.prepare('UPDATE work_tasks SET next_refs_json = ?, updated_at = ? WHERE task_id = ?').run(
      JSON.stringify(nextRefs),
      Date.now(),
      task.taskId,
    );
    try {
      this.db.prepare(`
        INSERT INTO task_refs (
          task_id, short_ref, space, target_id, target_version, delivered_level,
          full_parts_json, body_total, bound_meta_json, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        task.taskId,
        shortRef,
        space,
        id,
        version,
        deliveredLevel,
        bodyTotal,
        boundMeta ? JSON.stringify(boundMeta) : null,
        Date.now(),
      );
    } catch {
      this.db.prepare(`
        INSERT INTO task_refs (
          task_id, short_ref, space, target_id, target_version, delivered_level,
          full_parts_json, body_total, bound_meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
      `).run(
        task.taskId,
        shortRef,
        space,
        id,
        version,
        deliveredLevel,
        bodyTotal,
        boundMeta ? JSON.stringify(boundMeta) : null,
      );
    }
    return shortRef;
  }

  resolveRef(taskId, shortRef) {
    if (!taskId || !shortRef) return null;
    const row = this.db.prepare('SELECT * FROM task_refs WHERE task_id = ? AND short_ref = ?').get(taskId, shortRef);
    if (!row) return null;
    return {
      shortRef: row.short_ref,
      space: row.space,
      id: row.target_id,
      version: row.target_version,
      deliveredLevel: row.delivered_level,
      fullParts: JSON.parse(row.full_parts_json || '[]'),
      bodyTotal: row.body_total,
      boundMeta: row.bound_meta_json ? JSON.parse(row.bound_meta_json) : null,
    };
  }

  listRefs(taskId) {
    return this.db.prepare('SELECT * FROM task_refs WHERE task_id = ?').all(taskId).map((row) => ({
      shortRef: row.short_ref,
      space: row.space,
      id: row.target_id,
      version: row.target_version,
      deliveredLevel: row.delivered_level,
      fullParts: JSON.parse(row.full_parts_json || '[]'),
      bodyTotal: row.body_total,
      boundMeta: row.bound_meta_json ? JSON.parse(row.bound_meta_json) : null,
    }));
  }

  recordDeliveryRange(taskId, shortRef, partName, startCp, endCp, totalCp) {
    const existing = this.db
      .prepare('SELECT start_cp AS start, end_cp AS end FROM delivery_ranges WHERE task_id = ? AND short_ref = ? AND part_name = ?')
      .all(taskId, shortRef, partName);
    const merged = mergeRanges([...existing, { start: startCp, end: endCp }]);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM delivery_ranges WHERE task_id = ? AND short_ref = ? AND part_name = ?').run(taskId, shortRef, partName);
      const ins = this.db.prepare('INSERT INTO delivery_ranges(task_id, short_ref, part_name, start_cp, end_cp) VALUES (?, ?, ?, ?, ?)');
      for (const r of merged) ins.run(taskId, shortRef, partName, r.start, r.end);

      const cov = computeCoverage(merged, totalCp);
      const refRow = this.db.prepare('SELECT delivered_level, full_parts_json FROM task_refs WHERE task_id = ? AND short_ref = ?').get(taskId, shortRef);
      if (refRow) {
        const fullParts = new Set(JSON.parse(refRow.full_parts_json || '[]'));
        if (cov.complete) fullParts.add(partName);
        const nextLevel = cov.complete && (partName === 'body' || partName === 'all') ? 'full_body' : 'partial_body';
        const rank = { located: 1, metadata: 2, partial_body: 3, full_body: 4 };
        const effectiveLevel = (rank[nextLevel] > (rank[refRow.delivered_level] ?? 0)) ? nextLevel : refRow.delivered_level;
        this.db.prepare('UPDATE task_refs SET delivered_level = ?, full_parts_json = ?, body_total = COALESCE(?, body_total) WHERE task_id = ? AND short_ref = ?')
          .run(effectiveLevel, JSON.stringify([...fullParts]), partName === 'body' ? totalCp : null, taskId, shortRef);
      }
      this.db.exec('COMMIT');
      return cov;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  getRefCoverage(taskId, shortRef, partName = 'body') {
    const refRow = this.db.prepare('SELECT delivered_level, body_total, full_parts_json FROM task_refs WHERE task_id = ? AND short_ref = ?').get(taskId, shortRef);
    if (!refRow) return { covered: 0, total: 0, ratio: 0, complete: false, deliveredLevel: 'none' };
    if (refRow.body_total == null) {
      return {
        covered: 0,
        total: 0,
        ratio: refRow.delivered_level === 'full_body' ? 1 : 0,
        complete: refRow.delivered_level === 'full_body',
        deliveredLevel: refRow.delivered_level,
        fullParts: JSON.parse(refRow.full_parts_json || '[]'),
      };
    }
    const ranges = this.db
      .prepare('SELECT start_cp AS start, end_cp AS end FROM delivery_ranges WHERE task_id = ? AND short_ref = ? AND part_name = ?')
      .all(taskId, shortRef, partName);
    const cov = computeCoverage(ranges, refRow.body_total);
    return {
      ...cov,
      complete: refRow.delivered_level === 'full_body' || cov.complete,
      deliveredLevel: refRow.delivered_level,
      fullParts: JSON.parse(refRow.full_parts_json || '[]'),
    };
  }

  createCursor(taskId, toolName, snapshotId, payload, now = Date.now()) {
    const cursorId = `cur-${crypto.randomBytes(8).toString('hex')}`;
    this.db.prepare(`
      INSERT INTO access_cursors(cursor_id, task_id, tool_name, snapshot_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(cursorId, taskId, toolName, snapshotId, JSON.stringify(payload), now);
    return cursorId;
  }

  readCursor(cursorId) {
    const row = this.db.prepare('SELECT * FROM access_cursors WHERE cursor_id = ?').get(cursorId);
    if (!row) return null;
    return {
      cursorId: row.cursor_id,
      taskId: row.task_id,
      toolName: row.tool_name,
      snapshotId: row.snapshot_id,
      payload: JSON.parse(row.payload_json || '{}'),
      createdAt: row.created_at,
    };
  }
}
