import crypto from 'node:crypto';
import path from 'node:path';
import { estimateTokens, resolveLayout, sliceCodePoints } from '../../core/constants.mjs';
import { evaluateRestrictions } from '../../domain/observations.mjs';
import { readProjectWorkProgress } from '../../domain/work-progress.mjs';
import { runReadBracket } from '../../domain/materializer.mjs';
import { readSkillPart } from '../../domain/skills.mjs';
import { loadEffectiveObservations } from '../../search/engine.mjs';
import { matchParameters } from '../../search/param-matcher.mjs';
import { loadCorpusSessionWindow } from '../../corpus/session-window.mjs';
import { recordSessionDelivery } from '../../governance/evidence-lineage.mjs';
import {
  PENDING_SESSION_OPS,
  formatEntryState,
  loadEntryWithClaims,
  parseJson,
  readCorpusRecordById,
  resolveTargetLocator,
} from './entry-loader.mjs';
import {
  buildHistoryItem,
  buildProvenanceItem,
  buildTaskContextItem,
  buildUpdatesItem,
} from './read-task-context.mjs';

// 3. memory_read (Spec §3.3.3)
export function handleRead(ctx, args = {}) {
  const taskId = args.task || `work-${crypto.randomUUID()}`;
  if (ctx.session) ctx.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
  const maxTokens = Math.max(100, Math.min(32000, Number(args.maxTokens) || 2400));

  // Resolve optional cursor to resume truncated read cleanly
  let reqItems = Array.isArray(args.items) ? [...args.items] : [];
  if (args.cursor) {
    const cur = ctx.readSession?.readCursor(args.cursor);
    if (!cur) throw new Error(`Unknown or expired cursor '${args.cursor}'.`);
    const p = cur.payload ?? {};
    const resumedItem = {
      target: p.target,
      part: p.part ?? 'body',
      range: { start: Number(p.nextStart) || 0 },
    };
    if (reqItems.length === 0) {
      reqItems = [resumedItem];
    } else {
      reqItems[0] = { ...reqItems[0], ...resumedItem, target: reqItems[0].target ?? resumedItem.target };
    }
  }

  const pendingOps = { deliveryRanges: [], pendingCursors: [] };
  const isBatch = reqItems.length > 1;

  const bracket = runReadBracket(ctx.stateDb, ctx.indexDb, ctx.root, ({ visibility, overlay }) => {
    const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(ctx.indexDb, overlay);
    const outItems = [];
    let remainingTokens = maxTokens;

    for (const reqItem of reqItems) {
      const section = reqItem.section ?? 'body';
      let rawTarget = reqItem.target;
      if (rawTarget?.id === '@workspace') {
        if (args._workspaceProjectId) {
          rawTarget = { ...rawTarget, id: args._workspaceProjectId };
        } else {
          const msg = '当前未识别到匹配的工作区项目（@workspace）；请显式传入具体项目 id。';
          if (isBatch) {
            outItems.push({ target: rawTarget, error: msg });
            continue;
          }
          throw new Error(msg);
        }
      }
      let resolved;
      try {
        resolved = resolveTargetLocator(ctx.indexDb, ctx.readSession, taskId, rawTarget, overlay);
      } catch (err) {
        if (isBatch) {
          outItems.push({ target: rawTarget ?? null, error: err?.message ?? String(err) });
          continue;
        }
        throw err;
      }

      // Feedback / counterexample reading (space === 'feedback' -> F# refs)
      if (resolved.space === 'feedback') {
        const evRow = ctx.indexDb
          .prepare('SELECT * FROM observation_events WHERE event_id = ? OR feedback_id = ? ORDER BY feedback_revision DESC LIMIT 1')
          .get(resolved.id, resolved.id);
        if (!evRow) {
          outItems.push({ target: resolved, error: 'not_found' });
          continue;
        }
        const fbText = [
          `eventId: ${evRow.event_id}`,
          `entry: ${evRow.id}@${evRow.version}${evRow.claim_id ? `#${evRow.claim_id}` : ''}`,
          `verdict: ${evRow.verdict} (${evRow.method})`,
          evRow.scope_json && evRow.scope_json !== '{}' ? `scope: ${evRow.scope_json}` : null,
          evRow.parameters_json && evRow.parameters_json !== '{}' ? `parameters: ${evRow.parameters_json}` : null,
          evRow.user_quote ? `userQuote: ${evRow.user_quote}` : null,
          `evidence: ${evRow.evidence}`,
        ].filter(Boolean).join('\n');
        const sliced = sliceCodePoints(fbText, reqItem.range?.start ?? 0, reqItem.range?.end);
        const ref = resolved.shortRef || ctx._bindRefSafe(taskId, {
          space: 'feedback',
          id: evRow.event_id,
          version: String(evRow.feedback_revision ?? 1),
          deliveredLevel: sliced.truncated ? 'partial_body' : 'full_body',
          bodyTotal: sliced.total,
        });
        if (ctx.session && ref) {
          ctx.session.recordDeliveryRange(taskId, ref, reqItem.part ?? 'body', sliced.start, sliced.end, sliced.total);
        } else if (!ctx.session) {
          pendingOps.deliveryRanges.push({
            space: 'feedback', id: evRow.event_id, version: String(evRow.feedback_revision ?? 1),
            shortRef: ref ?? null, partName: reqItem.part ?? 'body', start: sliced.start, end: sliced.end, total: sliced.total,
          });
        }
        outItems.push({
          ...(ref ? { ref } : {}),
          space: 'feedback',
          id: evRow.event_id,
          version: String(evRow.feedback_revision ?? 1),
          feedbackId: evRow.feedback_id,
          entryId: evRow.id,
          claimId: evRow.claim_id,
          verdict: evRow.verdict,
          content: sliced.text,
          range: { start: sliced.start, end: sliced.end, total: sliced.total },
          truncated: sliced.truncated,
        });
        continue;
      }

      // Corpus reading
      if (resolved.space === 'corpus') {
        const found = readCorpusRecordById(ctx.root, ctx.indexDb, resolved.id);
        if (!found) {
          outItems.push({ target: resolved, error: 'not_found' });
          continue;
        }
        const fullText = found.record.messages.map((m, i) => `[${i}] ${m.role}(${m.kind}): ${m.content}`).join('\n\n');
        const sliced = sliceCodePoints(fullText, reqItem.range?.start ?? 0, reqItem.range?.end);
        const ref = resolved.shortRef || ctx._bindRefSafe(taskId, { space: 'corpus', id: resolved.id, version: found.row.content_hash, deliveredLevel: sliced.truncated ? 'partial_body' : 'full_body', bodyTotal: sliced.total });
        if (ctx.session && ref) {
          ctx.session.recordDeliveryRange(taskId, ref, reqItem.part ?? 'body', sliced.start, sliced.end, sliced.total);
        } else if (!ctx.session) {
          pendingOps.deliveryRanges.push({
            space: 'corpus', id: resolved.id, version: found.row.content_hash,
            shortRef: ref ?? null, partName: reqItem.part ?? 'body', start: sliced.start, end: sliced.end, total: sliced.total,
          });
        }
        const occurredAt = found.record?.time?.completedAt
          ? String(found.record.time.completedAt).slice(0, 10)
          : (found.row.completed_at ? new Date(found.row.completed_at).toISOString().slice(0, 10) : null);
        const sessionWindow = reqItem.contextWindow
          ? loadCorpusSessionWindow(ctx.root, ctx.indexDb, resolved.id, {
              beforeTurns: reqItem.beforeTurns ?? 2,
              afterTurns: reqItem.afterTurns ?? 1,
              maxContextChars: reqItem.maxContextChars ?? 4000,
            })
          : null;
        outItems.push({
          ...(ref ? { ref } : {}),
          space: 'corpus',
          id: resolved.id,
          version: found.row.content_hash,
          turnKind: found.row.turn_kind,
          projectKey: found.row.project_key,
          projectConfidence: found.row.project_confidence,
          ...(occurredAt ? { occurredAt } : {}),
          content: sliced.text,
          range: { start: sliced.start, end: sliced.end, total: sliced.total },
          truncated: sliced.truncated,
          ...(sessionWindow ? { sessionWindow } : {}),
        });
        continue;
      }

      // Memory / Cognition / Skill reading
      const loaded = loadEntryWithClaims(ctx.root, ctx.indexDb, overlay, resolved.space, resolved.id, resolved.version);
      if (!loaded) {
        outItems.push({ target: resolved, error: 'not_found' });
        continue;
      }
      const { entry, claims } = loaded;
      // Share exact parameter/condition matching with memory_search (P1 #2)
      let savedTaskConditions = {};
      if (ctx.stateDb && taskId) {
        try {
          const wt = ctx.stateDb.prepare('SELECT conditions_json FROM work_tasks WHERE task_id = ?').get(taskId);
          if (wt?.conditions_json) savedTaskConditions = parseJson(wt.conditions_json, {});
        } catch {}
      }
      const mergedConditions = { ...savedTaskConditions, ...(args.conditions ?? {}) };
      const paramEval = matchParameters({
        query: reqItem.claim ?? '',
        conditions: mergedConditions,
        candidateParameters: entry.parameters ?? {},
        candidateClaims: claims,
        displayedText: `${entry.title}\n${entry.body ?? ''}`,
        extractFromText: false,
      });
      const restr = evaluateRestrictions(entry, {
        claims,
        leafEvents,
        allEventsByFeedbackId: latestByFeedbackId,
        requestedConditions: mergedConditions,
        requestedParameters: paramEval.requested.parameters,
      });
      const entryState = formatEntryState(entry, restr, paramEval);
      const ref = resolved.shortRef || ctx._bindRefSafe(taskId, { space: entry.space, id: entry.id, version: entry.version, deliveredLevel: 'metadata' });

      if (section === 'task_context') {
        outItems.push(buildTaskContextItem(ctx, {
          entry, ref, entryState, paramEval, leafEvents, latestByFeedbackId, mergedConditions, args, taskId,
        }));
        continue;
      }
      if (section === 'provenance') {
        outItems.push(buildProvenanceItem(ctx, { entry, ref }));
        continue;
      }
      if (section === 'updates') {
        outItems.push(buildUpdatesItem(ctx, { entry, ref, entryState, paramEval }));
        continue;
      }
      if (section === 'history') {
        outItems.push(buildHistoryItem(ctx, { entry, ref }));
        continue;
      }

      // Default section = 'body'
      // O(1) claim evidence lookup when reqItem.claim is passed!
      let claimEvidenceHits = null;
      if (reqItem.claim) {
        const qClaim = String(reqItem.claim).trim().toLowerCase();
        const matchedClaim = claims.find(
          (c) => c.claimId.toLowerCase() === qClaim || c.statement.toLowerCase().includes(qClaim),
        );
        if (matchedClaim) {
          const links = ctx.indexDb
            .prepare('SELECT * FROM claim_evidence_links WHERE space = ? AND entry_id = ? AND claim_id = ? AND claim_version = ?')
            .all(entry.space, entry.id, matchedClaim.claimId, matchedClaim.claimVersion);
          claimEvidenceHits = {
            mode: 'o1_indexed_claim',
            claim: matchedClaim,
            links: links.map((l) => ({
              sourceSpace: l.source_space,
              sourceId: l.source_id,
              sourceVersion: l.source_version,
              part: l.part_name,
              range: l.start_cp != null ? { start: l.start_cp, end: l.end_cp } : null,
            })),
          };
        } else {
          // Fallback substring search across entry_claims & body
          const bodyStr = entry.body ?? '';
          const idxPos = bodyStr.toLowerCase().indexOf(qClaim);
          claimEvidenceHits = {
            mode: 'body_locate',
            found: idxPos >= 0,
            range: idxPos >= 0 ? { start: Array.from(bodyStr.slice(0, idxPos)).length, end: Array.from(bodyStr.slice(0, idxPos + qClaim.length)).length } : null,
          };
        }
      }

      let contentText = entry.body ?? '';
      let partName = reqItem.part ?? 'body';
      if (entry.form === 'skill' && reqItem.part && reqItem.part !== 'body') {
        const layout = resolveLayout(ctx.root, { host: ctx.host, runtimeDir: ctx.runtimeDir });
        const skillDir = path.join(layout.skillsDir, entry.id);
        const partContent = readSkillPart(skillDir, reqItem.part);
        if (partContent !== null) contentText = partContent;
      }

      // Token budget auto-truncation by Unicode code points
      const startCp = reqItem.range?.start ?? 0;
      let endCp = reqItem.range?.end;
      const fullSlice = sliceCodePoints(contentText, startCp, endCp);
      let finalSlice = fullSlice;
      let nextCursor = null;
      if (estimateTokens(fullSlice.text) > remainingTokens && fullSlice.text.length > 80) {
        // Binary search codepoint cutoff fitting remainingTokens
        const cps = Array.from(fullSlice.text);
        let lo = 40;
        let hi = cps.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (estimateTokens(cps.slice(0, mid).join('')) <= remainingTokens) lo = mid;
          else hi = mid - 1;
        }
        finalSlice = sliceCodePoints(contentText, startCp, startCp + lo);
        const cursorPayload = {
          target: { space: entry.space, id: entry.id, version: entry.version },
          part: partName,
          nextStart: finalSlice.end,
        };
        if (ctx.session) {
          nextCursor = ctx.session.createCursor(taskId, 'memory_read', visibility.snapshot_id, cursorPayload);
        } else {
          pendingOps.pendingCursors.push({
            itemIndex: outItems.length,
            toolName: 'memory_read',
            snapshotId: visibility.snapshot_id,
            payload: cursorPayload,
          });
        }
      }
      remainingTokens = Math.max(80, remainingTokens - estimateTokens(finalSlice.text));

      if (ctx.session && ref) {
        ctx.session.recordDeliveryRange(taskId, ref, partName, finalSlice.start, finalSlice.end, finalSlice.total);
      } else if (!ctx.session) {
        pendingOps.deliveryRanges.push({
          space: entry.space, id: entry.id, version: entry.version,
          shortRef: ref ?? null, partName, start: finalSlice.start, end: finalSlice.end, total: finalSlice.total,
        });
      }

      // Attach liveProject summary for project cognition nodes (Spec §3.3.3)
      let liveProject = null;
      if (entry.form === 'cognition' && entry.cognitionKind === 'project') {
        const wp = readProjectWorkProgress(ctx.root, entry.id, { host: ctx.host, runtimeDir: ctx.runtimeDir });
        liveProject = {
          activeWorkId: wp.activeWorkId,
          activeWork: wp.works.find((w) => w.workId === wp.activeWorkId) ?? null,
        };
      }

      outItems.push({
        ...(ref ? { ref } : {}),
        space: entry.space,
        id: entry.id,
        version: entry.version,
        form: entry.form,
        type: entry.cognitionKind ?? entry.memType ?? entry.form,
        title: entry.title,
        purpose: entry.purpose,
        state: entryState,
        conditionMatch: paramEval.conditionMatch,
        conflictingConditions: paramEval.conflictingConditions,
        missingLiterals: paramEval.missingLiterals,
        canApply: entryState.canApply,
        userMaintained: Boolean(entry.userMaintained ?? entry.user_maintained),
        ...(entry.selfKind ? { selfKind: entry.selfKind } : {}),
        ...(entry.craftKind ? { craftKind: entry.craftKind } : {}),
        ...(entry.openQuestions?.length ? { openQuestions: entry.openQuestions } : {}),
        ...(entry.falsifiedReason ? { falsifiedReason: entry.falsifiedReason } : {}),
        ...(paramEval.claimMatches?.length ? { claimMatches: paramEval.claimMatches } : {}),
        ...(paramEval.parallelConditions?.length ? { parallelConditions: paramEval.parallelConditions } : {}),
        ...(paramEval.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: paramEval.missingDistinguishingKeys } : {}),
        pendingEscalations: ctx._queryPendingEscalationsForId(entry.id),
        ...(entry.parameters && Object.keys(entry.parameters).length > 0 ? { parameters: entry.parameters } : {}),
        claims,
        part: partName,
        content: entry.body === null ? null : finalSlice.text,
        range: { start: finalSlice.start, end: finalSlice.end, total: finalSlice.total },
        truncated: finalSlice.truncated,
        ...(nextCursor ? { nextCursor } : {}),
        ...(liveProject ? { liveProject } : {}),
        ...(claimEvidenceHits ? { claimEvidence: claimEvidenceHits } : {}),
        ...(entry.skillManifest ? { skillParts: entry.skillManifest.files?.map((f) => f.rel) } : {}),
      });
    }

    const resp = { task: taskId, snapshotId: visibility.snapshot_id, feedbackEpoch: visibility.feedback_epoch, items: outItems };
    if (args._sessionId && ctx.stateDb && !ctx.stateDb._isReadOnly && outItems.length > 0) {
      try {
        recordSessionDelivery(ctx.stateDb, {
          platform: args._platform || 'unknown',
          hostInstance: args._hostInstance || 'default',
          sessionId: args._sessionId,
          turnId: args._turnId || null,
          turnOrder: Number.isInteger(args._turnOrder) ? args._turnOrder : null,
          deliveredAt: Number.isFinite(args._nowMs) ? args._nowMs : Date.now(),
          entries: outItems.filter((it) => it && !it.error && it.space !== 'corpus' && it.id).map((it) => ({
            id: it.id,
            version: it.version ?? null,
          })),
        });
      } catch {}
    }
    if (!ctx.session && (pendingOps.deliveryRanges.length > 0 || pendingOps.pendingCursors.length > 0)) {
      Object.defineProperty(resp, PENDING_SESSION_OPS, { value: pendingOps, enumerable: false });
    }
    return resp;
  }, { host: ctx.host, runtimeDir: ctx.runtimeDir });

  return bracket.response;
}
