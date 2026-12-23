// Pure Markdown section-level patching and anti-destruction guards for YM-memory learner revisions.

const FENCE_RE = /^\s*(```|~~~)/;
const H2_RE = /^##\s+(.+?)\s*$/;

function normalizeHeading(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMarkdownSections(markdownText) {
  const text = String(markdownText ?? '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const sections = [];
  let inFence = false;
  let fenceMarker = '';
  let current = { heading: null, headingLine: null, lines: [] };

  for (const line of lines) {
    const fm = line.match(FENCE_RE);
    if (fm) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fm[1];
      } else if (line.trim().startsWith(fenceMarker)) {
        inFence = false;
        fenceMarker = '';
      }
      current.lines.push(line);
      continue;
    }

    if (!inFence) {
      const hm = line.match(H2_RE);
      if (hm) {
        sections.push(current);
        current = { heading: hm[1].trim(), headingLine: line, lines: [] };
        continue;
      }
    }
    current.lines.push(line);
  }
  sections.push(current);
  return sections;
}

function serializeSections(sections) {
  const parts = [];
  for (const sec of sections) {
    const bodyText = sec.lines.join('\n').replace(/\s+$/g, '');
    if (sec.heading === null) {
      if (bodyText.length > 0) parts.push(bodyText);
    } else {
      const header = sec.headingLine ?? `## ${sec.heading}`;
      if (bodyText.trim().length > 0) {
        const trimmedStart = bodyText.replace(/^\n+/, '');
        parts.push(`${header}\n${trimmedStart}`);
      } else {
        parts.push(header);
      }
    }
  }
  return parts.join('\n\n').replace(/\s+$/g, '');
}

function findSectionIndex(sections, rawHeading) {
  const target = normalizeHeading(rawHeading);
  if (!target) return -1;
  const exactIdx = sections.findIndex((s) => s.heading !== null && normalizeHeading(s.heading) === target);
  if (exactIdx >= 0) return exactIdx;
  const targetLower = target.toLowerCase();
  return sections.findIndex((s) => s.heading !== null && normalizeHeading(s.heading).toLowerCase() === targetLower);
}

function availableHeadingsOf(sections) {
  return sections.filter((s) => s.heading !== null).map((s) => s.heading);
}

export function extractLevel2Headings(markdownText) {
  return availableHeadingsOf(parseMarkdownSections(markdownText));
}

export function applyMarkdownPatchOps(existingBody, patchOps) {
  if (!Array.isArray(patchOps) || patchOps.length === 0) {
    return {
      ok: false,
      code: 'PATCH_OPS_EMPTY',
      message: 'patch_revise 需要非空 patchOps 数组。',
    };
  }

  let sections = parseMarkdownSections(existingBody);

  for (let i = 0; i < patchOps.length; i++) {
    const patch = patchOps[i];
    if (!patch || typeof patch !== 'object') {
      return {
        ok: false,
        code: 'PATCH_OP_INVALID',
        index: i,
        message: `patchOps[${i}] 必须是对象。`,
      };
    }
    const op = String(patch.op ?? '').trim();
    if (op === 'replace_lead') {
      const body = String(patch.body ?? '').replace(/\r\n/g, '\n').trim();
      if (!body) {
        return {
          ok: false,
          code: 'PATCH_BODY_REQUIRED',
          index: i,
          heading: '__lead__',
          message: `patchOps[${i}] (replace_lead) 缺少非空 body。`,
        };
      }
      const leadIdx = sections.findIndex((s) => s.heading === null);
      if (leadIdx >= 0) {
        const existingLeadLines = sections[leadIdx].lines;
        const firstNonEmpty = existingLeadLines.find((l) => l.trim().length > 0) ?? '';
        const newStartsWithH1 = /^#\s+/.test(body);
        if (/^#\s+/.test(firstNonEmpty) && !newStartsWithH1) {
          sections[leadIdx] = { ...sections[leadIdx], lines: [firstNonEmpty, '', ...body.split('\n')] };
        } else {
          sections[leadIdx] = { ...sections[leadIdx], lines: body.split('\n') };
        }
      } else {
        sections.unshift({ heading: null, headingLine: null, lines: body.split('\n') });
      }
      continue;
    }
    const heading = normalizeHeading(patch.heading);
    if (!heading) {
      return {
        ok: false,
        code: 'PATCH_HEADING_REQUIRED',
        index: i,
        availableHeadings: availableHeadingsOf(sections),
        message: `patchOps[${i}] (${op || 'unknown'}) 缺少非空 heading。`,
      };
    }

    if (op === 'append_section') {
      const body = String(patch.body ?? '').replace(/\r\n/g, '\n').trim();
      if (!body) {
        return {
          ok: false,
          code: 'PATCH_BODY_REQUIRED',
          index: i,
          heading,
          message: `patchOps[${i}] (append_section) 缺少非空 body。`,
        };
      }
      sections.push({
        heading,
        headingLine: `## ${heading}`,
        lines: body.split('\n'),
      });
      continue;
    }

    const idx = findSectionIndex(sections, heading);
    if (idx < 0) {
      const available = availableHeadingsOf(sections);
      return {
        ok: false,
        code: 'PATCH_HEADING_NOT_FOUND',
        index: i,
        heading,
        availableHeadings: available,
        message: `patchOps[${i}] (${op}) 未找到目标二级标题 "${heading}"。可用标题：${available.length ? available.join(' | ') : '(无)'}`,
      };
    }

    if (op === 'insert_under_heading') {
      const body = String(patch.body ?? '').replace(/\r\n/g, '\n').trim();
      if (!body) {
        return {
          ok: false,
          code: 'PATCH_BODY_REQUIRED',
          index: i,
          heading,
          message: `patchOps[${i}] (insert_under_heading) 缺少非空 body。`,
        };
      }
      const existingLines = [...sections[idx].lines];
      while (existingLines.length > 0 && existingLines[existingLines.length - 1].trim() === '') {
        existingLines.pop();
      }
      const nextLines = existingLines.length > 0
        ? [...existingLines, ...body.split('\n')]
        : body.split('\n');
      sections[idx] = { ...sections[idx], lines: nextLines };
      continue;
    }

    if (op === 'replace_section') {
      const body = String(patch.body ?? '').replace(/\r\n/g, '\n').trim();
      if (!body) {
        return {
          ok: false,
          code: 'PATCH_BODY_REQUIRED',
          index: i,
          heading,
          message: `patchOps[${i}] (replace_section) 缺少非空 body。`,
        };
      }
      sections[idx] = { ...sections[idx], lines: body.split('\n') };
      continue;
    }

    if (op === 'delete_section') {
      const reason = String(patch.reason ?? '').trim();
      if (patch.confirmDelete !== true || !reason) {
        return {
          ok: false,
          code: 'PATCH_DELETE_UNCONFIRMED',
          index: i,
          heading,
          message: `patchOps[${i}] (delete_section "${heading}") 必须显式设置 confirmDelete: true 并填写非空 reason。`,
        };
      }
      sections.splice(idx, 1);
      continue;
    }

    return {
      ok: false,
      code: 'PATCH_OP_INVALID',
      index: i,
      heading,
      message: `patchOps[${i}] 的 op="${op}" 无效（允许：append_section | insert_under_heading | replace_section | delete_section）。`,
    };
  }

  return {
    ok: true,
    body: serializeSections(sections),
    headings: availableHeadingsOf(sections),
  };
}

function countNonWhitespaceCodePoints(text) {
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length;
}

export function evaluateAntiDestructionGuards(
  existingBody,
  nextBody,
  { maxShrinkRatio = 0.25, removedHeadings = [], allowShrinkage = false } = {},
) {
  const oldText = String(existingBody ?? '');
  const newText = String(nextBody ?? '');
  const ratio = Number.isFinite(Number(maxShrinkRatio))
    ? Math.max(0, Math.min(0.95, Number(maxShrinkRatio)))
    : 0.25;

  if (!allowShrinkage) {
    const oldCp = countNonWhitespaceCodePoints(oldText);
    const newCp = countNonWhitespaceCodePoints(newText);
    if (oldCp >= 200) {
      const minAllowed = Math.floor(oldCp * (1 - ratio));
      if (newCp < minAllowed) {
        const shrinkRatio = Number(((oldCp - newCp) / oldCp).toFixed(4));
        return {
          ok: false,
          code: 'SHRINKAGE_GUARD_TRIGGERED',
          oldLength: oldCp,
          newLength: newCp,
          shrinkRatio,
          maxShrinkRatio: ratio,
          message: `修订正文大幅缩水（${oldCp} -> ${newCp} 非空白字符，缩水 ${(shrinkRatio * 100).toFixed(1)}% > 上限 ${(ratio * 100).toFixed(1)}%）。请改用 patch_revise 局部修补或保留既有章节细节。`,
        };
      }
    }
  }

  const allowedRemoved = new Set(
    (Array.isArray(removedHeadings) ? removedHeadings : [])
      .map((h) => normalizeHeading(h).toLowerCase())
      .filter(Boolean),
  );
  const oldHeadings = extractLevel2Headings(oldText);
  const newHeadingSet = new Set(extractLevel2Headings(newText).map((h) => normalizeHeading(h).toLowerCase()));
  const missingHeadings = oldHeadings.filter((h) => {
    const norm = normalizeHeading(h).toLowerCase();
    return !newHeadingSet.has(norm) && !allowedRemoved.has(norm);
  });

  if (missingHeadings.length > 0) {
    return {
      ok: false,
      code: 'HEADING_LOSS_GUARD_TRIGGERED',
      missingHeadings,
      message: `修订静默删除了原有二级标题：[${missingHeadings.join(' | ')}]。如确需移除，请在 removedHeadings 中显式声明，否则请改用 patch_revise 或保留原节。`,
    };
  }

  return { ok: true };
}
