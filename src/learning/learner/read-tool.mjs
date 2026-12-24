import { sliceCodePoints } from '../../core/constants.mjs';
import {
  buildMaterialCheckItem,
  checkItemDataAccess,
  filterCatalogByProfile,
  hydratePreknowledgeBackingEvidence,
  loadCorpusUserMessagesFromDisk,
  lookupEntryPrivacy,
} from './access-filter.mjs';

// Execute a single read-only learner tool call with targetOnly enforcement, dataAccess screening & token budget cap
export function executeLearnerReadTool({
  name,
  args,
  perCallBudget,
  unit,
  unitRunner,
  workHandlers,
  root,
  indexDb,
  profile = null,
  policy = null,
  recipient = 'learner',
  outboundMaterials = null,
}) {
  if (!unit.includeMemoryContext && (name === 'memory_catalog' || name === 'memory_search')) {
    return {
      ok: false,
      code: 'TARGET_ONLY_SCOPE_VIOLATION',
      message: '当前处于 targetOnly 隔离模式，禁止访问主记忆库目录或检索；仅允许 memory_read 读取本单元锁定目标。',
    };
  }

  const searchMaxTokens = Math.max(200, Math.min(Number(args?.maxTokens) || 3200, 4000));
  const catalogMaxTokens = Math.max(200, Math.min(Number(args?.maxTokens) || 2400, 3200));
  const readMaxTokens = Math.max(400, Math.min(Number(args?.maxTokens) || perCallBudget, Math.min(perCallBudget, 12000)));
  if (!unit.deliveredFullKeys) unit.deliveredFullKeys = new Set();

  if (name === 'memory_catalog') {
    const rawRes = workHandlers.handleCatalog({
      ...(args ?? {}),
      task: unit.unitTaskId,
      maxTokens: catalogMaxTokens,
    });
    const res = profile ? filterCatalogByProfile(rawRes, indexDb, profile, { policy, recipient }) : rawRes;
    if (profile && res && typeof res === 'object') {
      const catMat = buildMaterialCheckItem({
        id: 'memory_catalog',
        text: JSON.stringify(res),
        privacy: 'framework',
        policy,
      });
      const chk = checkItemDataAccess(profile, catMat, { policy, recipient });
      if (!chk.ok) {
        return {
          ok: false,
          code: 'DATA_ACCESS_NOT_AUTHORIZED',
          restrictedCategories: chk.error.restrictedCategories ?? [],
          message: '目录内容含未授权敏感材料，已阻止外发。',
        };
      }
      outboundMaterials?.push(catMat);
    }
    return res;
  }

  if (name === 'memory_search') {
    const boundedLimit = Math.max(1, Math.min(Number(args?.limit) || 8, 12));
    const res = workHandlers.handleSearch({
      ...(args ?? {}),
      limit: boundedLimit,
      task: unit.unitTaskId,
      maxTokens: searchMaxTokens,
      _searchProfile: 'learning',
    });
    if (unit.comparisonIncomplete) {
      unit.supplementarySearchDone = true;
    }
    if (profile && Array.isArray(res?.items)) {
      const allowedItems = [];
      let omittedUnauthorized = 0;
      for (const it of res.items) {
        const meta = (it.privacy && Array.isArray(it.tags))
          ? { privacy: it.privacy, tags: it.tags }
          : ((it.space ?? 'main') !== 'corpus' && it.id ? lookupEntryPrivacy(indexDb, it.id, it.space ?? 'main') : { privacy: it.privacy ?? null, tags: it.tags ?? [] });
        const itMat = buildMaterialCheckItem({
          id: `search:${it.space ?? 'main'}:${it.id}`,
          text: `${it.title ?? ''}\n${it.snippet ?? ''}`,
          privacy: meta.privacy,
          sensitivity: it.sensitivity ?? null,
          tags: meta.tags,
          policy,
        });
        const chk = checkItemDataAccess(profile, itMat, { policy, recipient });
        if (!chk.ok) {
          omittedUnauthorized++;
          continue;
        }
        outboundMaterials?.push(itMat);
        allowedItems.push(it);
      }
      return {
        ...res,
        items: allowedItems,
        ...(omittedUnauthorized > 0 ? { omittedUnauthorized } : {}),
      };
    }
    return res;
  }

  if (name === 'memory_read') {
    const reqItems = Array.isArray(args?.items) ? args.items : [];
    if (reqItems.length === 0) {
      return {
        ok: false,
        code: 'MISSING_READ_ITEMS',
        expectedFields: ['items'],
        message: 'memory_read 需要非空 items 数组，如 {"items":[{"target":{"ref":"C1"}}]}。',
      };
    }

    const boundByRef = new Map(unit.boundTargets.map((t) => [t.ref, t]));
    const boundById = new Map(unit.boundTargets.map((t) => [`${t.space}:${t.id}`, t]));
    const allowedIds = new Set(unit.boundTargets.map((t) => t.id));
    const diskItems = [];
    const resultsByIdx = new Array(reqItems.length);

    for (let i = 0; i < reqItems.length; i++) {
      const reqItem = reqItems[i];
      const tgt = reqItem?.target ?? {};
      const inMem = (tgt.ref && boundByRef.get(tgt.ref))
        || (tgt.id && boundById.get(`${tgt.space || 'corpus'}:${tgt.id}`));

      if (!unit.includeMemoryContext) {
        const resolvedRef = tgt.ref ? unitRunner.sessionMgr.resolveRef(unit.unitTaskId, tgt.ref) : null;
        const targetId = inMem?.id ?? resolvedRef?.id ?? tgt.id;
        if (!targetId || !allowedIds.has(targetId)) {
          resultsByIdx[i] = {
            target: tgt,
            error: 'TARGET_ONLY_SCOPE_VIOLATION',
            message: `targetOnly 隔离模式禁止读取非锁定目标 '${targetId ?? tgt.ref}'。`,
          };
          continue;
        }
      }

      // Serve in-memory locked target directly when text was injected on unit creation
      if (inMem && typeof inMem.text === 'string' && inMem.text.length > 0 && (!reqItem.section || reqItem.section === 'body')) {
        const sliced = sliceCodePoints(inMem.text, reqItem.range?.start ?? 0, reqItem.range?.end);
        const sec = reqItem.section || 'body';
        const fullKey = `${inMem.space}:${inMem.id}:${inMem.version ?? ''}:${sec}:${sliced.start}:${sliced.end}`;
        if (!reqItem.range && !sliced.truncated && unit.deliveredFullKeys.has(fullKey)) {
          resultsByIdx[i] = {
            ref: inMem.ref,
            space: inMem.space,
            id: inMem.id,
            version: inMem.version,
            status: 'already_delivered',
            note: '全文已在前文 inlineMaterials 或本单元前序轮次完整交付，请直接使用前文内容。',
            range: { start: sliced.start, end: sliced.end, total: sliced.total },
            truncated: false,
          };
          continue;
        }
        const winText = inMem.sessionWindow?.formattedView ?? '';
        if (profile) {
          const tMat = buildMaterialCheckItem({
            id: `${inMem.space}:${inMem.id}`,
            text: [sliced.text, winText].filter(Boolean).join('\n'),
            privacy: inMem.privacy ?? (inMem.space === 'corpus' ? null : 'private'),
            sensitivity: inMem.sensitivity ?? null,
            tags: inMem.tags ?? [],
            policy,
          });
          const chk = checkItemDataAccess(profile, tMat, { policy, recipient });
          if (!chk.ok) {
            throw chk.error;
          }
          outboundMaterials?.push(tMat);
        }
        unitRunner.recordUnitRead(unit, {
          ref: inMem.ref,
          space: inMem.space,
          id: inMem.id,
          version: inMem.version,
          part: reqItem.part ?? 'body',
          startCp: sliced.start,
          endCp: sliced.end,
          totalCp: sliced.total,
          text: sliced.text,
          userMessages: inMem.userMessages ?? [],
        });
        hydratePreknowledgeBackingEvidence(root, indexDb, unit, inMem.ref, inMem.space, inMem.id, inMem.version);
        if (!sliced.truncated) unit.deliveredFullKeys.add(fullKey);
        resultsByIdx[i] = {
          ref: inMem.ref,
          space: inMem.space,
          id: inMem.id,
          version: inMem.version,
          content: sliced.text,
          range: { start: sliced.start, end: sliced.end, total: sliced.total },
          truncated: sliced.truncated,
          ...(inMem.sessionWindow ? { sessionWindow: inMem.sessionWindow } : {}),
        };
      } else {
        // Check duplicate full-body disk read before calling handleRead
        const isFullBodyReq = !reqItem.range && (!reqItem.section || reqItem.section === 'body');
        if (isFullBodyReq) {
          const resolved = tgt.ref
            ? unitRunner.sessionMgr.resolveRef(unit.unitTaskId, tgt.ref)
            : (tgt.id ? { space: tgt.space || 'main', id: tgt.id, version: tgt.version ?? null } : null);
          if (resolved?.id) {
            const prefixKey = `${resolved.space || 'main'}:${resolved.id}:${resolved.version ?? ''}:body:0:`;
            const dupKey = [...unit.deliveredFullKeys].find((k) => k.startsWith(prefixKey));
            if (dupKey) {
              const total = Number(dupKey.slice(prefixKey.length));
              resultsByIdx[i] = {
                ref: tgt.ref ?? null,
                space: resolved.space || 'main',
                id: resolved.id,
                version: resolved.version ?? null,
                status: 'already_delivered',
                note: '全文已在前文 inlineMaterials 或本单元前序轮次完整交付，请直接使用前文内容。',
                range: { start: 0, end: Number.isFinite(total) ? total : 0, total: Number.isFinite(total) ? total : 0 },
                truncated: false,
              };
              continue;
            }
          }
        }
        diskItems.push({ origIdx: i, reqItem });
      }
    }

    if (diskItems.length > 0) {
      let diskRes;
      try {
        diskRes = workHandlers.handleRead({
          task: unit.unitTaskId,
          conditions: args?.conditions ?? {},
          maxTokens: readMaxTokens,
          items: diskItems.map((d) => d.reqItem),
        });
      } catch (err) {
        return {
          ok: false,
          code: 'MEMORY_READ_ERROR',
          message: err.message,
        };
      }
      const returned = diskRes.items ?? [];
      for (let k = 0; k < diskItems.length; k++) {
        const item = returned[k] ?? { error: 'read_failed' };
        if (!item.error && profile) {
          const itemMat = buildMaterialCheckItem({
            id: `${item.space ?? 'main'}:${item.id ?? k}`,
            text: `${item.title ?? ''}\n${typeof item.content === 'string' ? item.content : ''}\n${item.sessionWindow?.formattedView ?? ''}`,
            privacy: item.privacy ?? (item.space === 'corpus' ? null : 'private'),
            sensitivity: item.sensitivity ?? null,
            tags: item.tags ?? [],
            policy,
          });
          const chk = checkItemDataAccess(profile, itemMat, { policy, recipient });
          if (!chk.ok) {
            resultsByIdx[diskItems[k].origIdx] = {
              ref: item.ref,
              space: item.space,
              id: item.id,
              error: 'DATA_ACCESS_NOT_AUTHORIZED',
              restrictedCategories: chk.error.restrictedCategories ?? [],
              message: '该条目包含未授权敏感/私有材料，已阻止向当前模型返回正文。',
            };
            continue;
          }
          outboundMaterials?.push(itemMat);
        }
        resultsByIdx[diskItems[k].origIdx] = item;
        if (!item.error && item.ref && typeof item.content === 'string') {
          const reqItem = diskItems[k].reqItem;
          const sec = reqItem.section || 'body';
          if (!item.truncated && sec === 'body' && (item.range?.start ?? 0) === 0 && item.id) {
            const totalLen = item.range?.total ?? item.range?.end ?? Array.from(item.content).length;
            unit.deliveredFullKeys.add(`${item.space ?? 'main'}:${item.id}:${item.version ?? ''}:body:0:${totalLen}`);
          }
          const prevText = unit.deliveredTexts.get(item.ref) ?? '';
          if (!prevText.includes(item.content)) {
            unit.deliveredTexts.set(item.ref, prevText ? `${prevText}\n${item.content}` : item.content);
          }
          if (item.space === 'corpus') {
            const uMsgs = loadCorpusUserMessagesFromDisk(root, indexDb, item.id);
            for (const um of uMsgs) {
              if (!unit.deliveredUserMessages.some((x) => x.ref === item.ref && x.text === um.content)) {
                unit.deliveredUserMessages.push({ ref: item.ref, text: um.content, turnKind: um.turnKind });
              }
            }
          } else if (String(item.space || '').startsWith('pre:')) {
            hydratePreknowledgeBackingEvidence(root, indexDb, unit, item.ref, item.space, item.id, item.version);
          }
        }
      }
    }

    return { task: unit.unitTaskId, items: resultsByIdx };
  }

  return {
    ok: false,
    code: 'UNKNOWN_TOOL',
    message: `不支持的工具 '${name}'，仅支持 memory_catalog / memory_search / memory_read / submit_learning_result。`,
  };
}
