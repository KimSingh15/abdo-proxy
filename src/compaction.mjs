// Conversation compaction planning: pure functions over request history.
// Preserves all system/developer items, first + latest user turns, and
// whole tool transactions (including adjacent signed reasoning items).
const byteLen = value => Buffer.byteLength(String(value ?? ''), 'utf8');
const toolKinds = new Map([
  ['function_call', ['call', 'function']], ['function_call_output', ['result', 'function']],
  ['custom_tool_call', ['call', 'custom']], ['custom_tool_call_output', ['result', 'custom']],
]);

export function toolRefs(item) {
  const refs = [];
  if (!item || typeof item !== 'object') return refs;
  const kind = toolKinds.get(item.type);
  if (kind) refs.push([kind[0], item.call_id, kind[1]]);
  if (Array.isArray(item.tool_calls)) for (const tc of item.tool_calls) refs.push(['call', tc?.id, 'chat']);
  if (item.role === 'tool') refs.push(['result', item.tool_call_id, 'chat']);
  for (const c of Array.isArray(item.content) ? item.content : []) {
    if (c?.type === 'tool_use') refs.push(['call', c.id, 'content']);
    if (c?.type === 'tool_result') refs.push(['result', c.tool_use_id, 'content']);
  }
  return refs;
}

function unsupportedContentTool(part) {
  if (!part || typeof part !== 'object') return false;
  if (part.type === 'tool_use' || part.type === 'tool_result') return false;
  // Other providers' call/result blocks have different pairing rules. Do not
  // treat those as ordinary text that can be dropped independently.
  return typeof part.type === 'string' && /(?:^|_)(?:tool|call|function)(?:_|$)/i.test(part.type) ||
    ['tool_use_id', 'tool_call_id', 'call_id', 'tool_calls', 'function_call'].some(key => Object.hasOwn(part, key));
}

function hasUnrecognizedToolStructure(item) {
  return item?.type != null && !['message', 'reasoning', 'agent_message', 'additional_tools'].includes(item.type) && !toolKinds.has(item.type) ||
    item?.function_call != null || item?.role === 'function' || // Legacy Chat calls have no IDs.
    item?.tool_calls != null && !Array.isArray(item.tool_calls) ||
    Array.isArray(item?.content) && item.content.some(unsupportedContentTool);
}

export function transactionInfo(input) {
  const calls = new Map(), spans = [], unmatched = new Set();
  let reasoningStart = 0;
  input.forEach((item, index) => {
    if (input[index - 1]?.type !== 'reasoning') reasoningStart = index;
    for (const [kind, id, family] of toolRefs(item)) {
      if (!isUsableToolId(id)) { unmatched.add(index); continue; }
      const entry = calls.get(id);
      if (kind === 'call') {
        if (entry) unmatched.add(index);
        else calls.set(id, { start: reasoningStart, index, family, complete: false });
      } else if (entry && !entry.complete && entry.family === family && entry.index < index) {
        spans.push([entry.start, index]);
        entry.complete = true;
      }
      else unmatched.add(index);
    }
  });
  for (const entry of calls.values()) if (!entry.complete) unmatched.add(entry.index);
  return { spans, unmatched };
}

// Overlapping call/result intervals form one batch, independent of budget or
// result order. Chat tool_calls share the same starting index by construction.
function transactionGroups(spans) {
  const groups = [];
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const previous = groups.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else groups.push([start, end]);
  }
  return groups;
}

export function compactionBudgetError(detail) {
  const error = new Error(`Cannot compact without losing protected history (${detail}). Compact in the client or increase the configured limit.`);
  error.code = 'relay_context_too_large';
  error.status = 413;
  return error;
}

export const isUserRequest = item => item?.role === 'user' &&
  (!Array.isArray(item.content) || item.content.length === 0 || item.content.some(part => part?.type !== 'tool_result'));

export const SUMMARY_PREFIX = '[Earlier conversation history, for reference; may be incomplete]\n';
const isGeneratedSummary = item => {
  if (item?.role !== 'assistant') return false;
  const text = Array.isArray(item.content) ? item.content[0]?.text : item.content;
  return typeof text === 'string' && text.startsWith(SUMMARY_PREFIX);
};

function isUsableToolId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value !== 'undefined' && value !== 'null';
}

// Repair Chat tool-call IDs damaged by an upstream format transform:
// assistant tool_calls[].id or tool tool_call_id can arrive missing, null,
// non-string, or as the literal string "undefined", which strict Chat
// upstreams reject with `messages.N.tool_call_id: Invalid input...`.
// Pair a broken tool result with the nearest preceding assistant tool call
// when possible; otherwise synthesize a stable-looking id.
export function repairChatToolIds(messages) {
  if (!Array.isArray(messages)) return 0;
  let repaired = 0;
  const freshId = index => `call_repaired_${index}`;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (Array.isArray(msg.tool_calls)) {
      msg.tool_calls.forEach((tc, j) => {
        if (tc && typeof tc === 'object' && !isUsableToolId(tc.id)) {
          tc.id = freshId(`${i}_${j}`);
          repaired++;
        }
      });
    }
    if (msg.role === 'tool' && !isUsableToolId(msg.tool_call_id)) {
      let paired = null;
      for (let k = i - 1; k >= 0 && !paired; k--) {
        const prev = messages[k];
        if (Array.isArray(prev?.tool_calls)) {
          for (const tc of prev.tool_calls) {
            if (tc && isUsableToolId(tc.id)) { paired = tc.id; break; }
          }
        }
      }
      msg.tool_call_id = paired || freshId(i);
      repaired++;
    }
  }
  return repaired;
}

// Whole gaps are independent: at a fixed number of extra slots only the
// largest byte saving matters. Work backwards so each gap can be used once.
function rescueGaps(candidates, capacity, required) {
  if (capacity < 1 || required <= 0 || !candidates.length) return [];
  if (candidates.reduce((sum, gap) => sum + gap.bytes, 0) < required) return [];
  const best = [{ saved: 0 }];
  let reachable = 0;
  for (const gap of candidates) {
    for (let i = Math.min(reachable, capacity - gap.slots); i >= 0; i--) {
      const prev = best[i];
      if (!prev) continue;
      const slots = i + gap.slots;
      const saved = prev.saved + gap.bytes;
      if (saved <= (best[slots]?.saved ?? 0)) continue;
      best[slots] = { saved, gap, prev };
      if (saved >= required) {
        const selected = [];
        for (let node = best[slots]; node.gap; node = node.prev) selected.push(node.gap);
        return selected;
      }
    }
    reachable = Math.min(capacity, reachable + gap.slots);
  }
  return [];
}

// Single-pass byte accounting (item sizes computed once) instead of
// re-stringifying the whole body per cut candidate like the local relay.
// options.itemBytes lets the raw-text path account for exact UTF-8 spans.
export function compactionPlan(body, limit, options = {}) {
  const inputKey = options.inputKey || 'input';
  const input = body[inputKey];
  if (!Array.isArray(input) || inputKey === 'input' && (body.previous_response_id || input.some(it => it?.type === 'item_reference'))) return null;
  const maxBytes = options.maxBodyBytes ?? Infinity;
  // Cheap pre-check (hot path): caller supplies the exact raw byte total, so
  // no per-item stringify is needed when the body already fits.
  if (!options.force && input.length <= limit && options.totalBodyBytes !== undefined && options.totalBodyBytes <= maxBytes) return null;
  const sizes = input.map((item, i) => options.itemBytes?.[i] ?? byteLen(JSON.stringify(item)));
  const emptyOverhead = options.emptyOverheadBytes ?? byteLen(JSON.stringify({ ...body, [inputKey]: [] }));
  const originalBytes = options.totalBodyBytes ?? emptyOverhead + sizes.reduce((a, b) => a + b, 0) + Math.max(0, input.length - 1);
  if (!options.force && input.length <= limit && originalBytes <= maxBytes) return null;
  if (input.length <= 1 && input.length <= limit && originalBytes <= maxBytes) return null;
  if (input.some(hasUnrecognizedToolStructure)) throw compactionBudgetError('unrecognized history item or tool association');
  const { spans, unmatched } = transactionInfo(input);
  if (unmatched.size) throw compactionBudgetError('unmatched or ambiguous tool references');
  const ranges = transactionGroups(spans);
  const latestBatch = ranges.at(-1);
  const users = input.flatMap((item, index) => isUserRequest(item) && !options.generatedSummaries?.has(item) ? [index] : []);
  const preferredUsers = new Set(users);
  const protectedIndices = new Set([input.length - 1, users.at(-1)]);
  if (options.preserveFirstUserTurn !== false) protectedIndices.add(users[0]);
  input.forEach((item, index) => {
    if (['system', 'developer'].includes(item?.role) || item?.type === 'additional_tools' || options.preserveItems?.has(item) ||
        options.generatedSummaries?.has(item) || isGeneratedSummary(item) ||
        preferredUsers.has(index) && toolRefs(item).length > 0) protectedIndices.add(index);
  });
  const groups = [];
  let range = 0;
  for (let start = 0; start < input.length;) {
    const batch = ranges[range]?.[0] === start ? ranges[range++] : null;
    const end = batch?.[1] ?? start;
    let bytes = 0, keep = !!batch && batch === latestBatch, user = false;
    for (let i = start; i <= end; i++) {
      bytes += sizes[i] + 1;
      keep ||= protectedIndices.has(i);
      user ||= preferredUsers.has(i);
    }
    groups.push({ start, end, bytes, count: end - start + 1, keep, user });
    start = end + 1;
  }
  // Each contiguous omitted run costs one summary and one separator, so a
  // summary never moves any dropped item across any retained original.
  const summaryCost = (options.summaryBytes ?? 0) + 1;
  let count = 0, bytes = emptyOverhead - 1;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.keep) { count += group.count; bytes += group.bytes; }
    else if (i === 0 || groups[i - 1].keep) { count++; bytes += summaryCost; }
  }
  const maxItems = Math.min(limit, input.length - (options.force || originalBytes <= maxBytes ? 1 : 0));
  const keepGroup = (i, target) => {
    const group = groups[i];
    if (group.keep) return;
    const summaryDelta = Number(i > 0 && !groups[i - 1].keep) +
      Number(i + 1 < groups.length && !groups[i + 1].keep) - 1;
    const addedItems = group.count + summaryDelta;
    const addedBytes = group.bytes + summaryDelta * summaryCost;
    if (count + addedItems > target || bytes + addedBytes > maxBytes) return;
    group.keep = true;
    count += addedItems;
    bytes += addedBytes;
  };
  // A short gap may cost less to keep intact than to summarize. Find those
  // gaps before declaring a byte failure; keeping part of a gap cannot save bytes.
  const savings = [];
  const keepGap = gap => {
    for (let i = gap.start; i < gap.end; i++) groups[i].keep = true;
    count += gap.slots;
    bytes -= gap.bytes;
  };
  for (let i = 0; i < groups.length;) {
    if (groups[i].keep) { i++; continue; }
    const start = i;
    let gapBytes = 0, slots = -1;
    while (i < groups.length && !groups[i].keep) {
      gapBytes += groups[i].bytes;
      slots += groups[i++].count;
    }
    if (gapBytes >= summaryCost) continue;
    const gap = { start, end: i, slots, bytes: summaryCost - gapBytes };
    if (slots === 0) keepGap(gap);
    else if (slots <= maxItems - count) savings.push(gap);
  }
  for (const gap of rescueGaps(savings, maxItems - count, bytes - maxBytes)) keepGap(gap);
  if (count > maxItems || bytes > maxBytes) {
    throw compactionBudgetError(`required items=${count}, target=${maxItems}, required bytes=${bytes}, max bytes=${maxBytes}`);
  }
  // On recovery aim for half the original item count, but allow protected
  // groups and their summaries to use the full configured limit.
  const target = options.force ? Math.max(count, Math.min(maxItems, Math.ceil(input.length / 2))) : maxItems;
  if (options.preserveAllUserTurns) for (let i = 0; i < groups.length; i++) if (groups[i].user) keepGroup(i, target);
  for (let i = groups.length - 1; i >= 0; i--) keepGroup(i, target);

  const keptIndices = [], droppedRuns = [];
  for (const { start, end, keep } of groups) {
    if (keep) for (let i = start; i <= end; i++) keptIndices.push(i);
    else if (droppedRuns.at(-1)?.end === start - 1) droppedRuns.at(-1).end = end;
    else droppedRuns.push({ start, end });
  }
  // A byte-only pass can fit by removing whitespace inside the history array.
  if (!droppedRuns.length && (options.force || originalBytes <= maxBytes)) throw compactionBudgetError('no safe history reduction');
  if (transactionInfo(keptIndices.map(i => input[i])).unmatched.size) {
    throw compactionBudgetError('incomplete tool transaction in the selected history');
  }
  const cut = droppedRuns[0]?.start ?? input.length;
  const prefixIndices = keptIndices.filter(i => i < cut), tailIndices = keptIndices.filter(i => i >= cut);
  return {
    prefix: prefixIndices.map(i => input[i]), tail: tailIndices.map(i => input[i]),
    prefixIndices, tailIndices, keptIndices, droppedRuns,
    extraSummaryBytes: maxBytes - bytes,
  };
}

export function historyExcerpt(items, maxChars = 60000) {
  const text = items.map(item => {
    const raw = JSON.stringify(item);
    return raw.length > 3000 ? raw.slice(0, 1500) + '\n[long item excerpted]\n' + raw.slice(-1500) : raw;
  }).join('\n');
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 120) / 2);
  return text.slice(0, half) + '\n[middle of older history omitted from this summary input]\n' + text.slice(-half);
}

// ── Root-aware raw-text indexing ─────────────────────────────────────────
// Free-plan oversized bodies cannot be fully JSON.parse'd. One native regex
// tokenizer pass both builds a tiny masked JSON skeleton (long string values
// elided; keys and short semantic fields kept) and indexes the ROOT
// input/messages array's complete top-level item spans. The JS loop only
// visits strings and structural brackets, never every payload character.

const JSON_TOKEN_RE = /"(?:\\.|[^"\\])*"|[{}[\]]/g;
const isWs = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

export function maskAndIndex(text, inputKey) {
  const re = new RegExp(JSON_TOKEN_RE.source, 'g');
  const chunks = [];
  let last = 0, depth = 0, lastKey = null;
  let arrOpen = -1, arrClose = -1, expectItem = false, historyKeys = 0;
  const spans = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    chunks.push(text.slice(last, m.index));
    last = re.lastIndex;
    const tok = m[0];
    if (tok[0] === '"') {
      let j = re.lastIndex;
      while (j < text.length && isWs(text[j])) j++;
      const isKey = text[j] === ':';
      if (depth === 1 && isKey) {
        lastKey = tok.includes('\\') ? JSON.parse(tok) : tok.slice(1, -1);
        if (lastKey === inputKey && ++historyKeys > 1) return null;
      }
      chunks.push(isKey || tok.length - 2 <= 160 ? tok : '""');
      continue;
    }
    chunks.push(tok);
    if (tok === '{' || tok === '[') {
      if (arrOpen < 0 && depth === 1 && tok === '[' && lastKey === inputKey) { arrOpen = m.index; expectItem = true; }
      else if (arrOpen >= 0 && arrClose < 0 && depth === 2) {
        if (expectItem && tok === '{') { spans.push({ start: m.index, end: -1 }); expectItem = false; }
        else if (expectItem) return null; // primitive/array root item: fail closed
      }
      depth++;
    } else {
      depth--;
      if (arrOpen >= 0 && arrClose < 0) {
        if (depth === 2 && tok === '}') { spans[spans.length - 1].end = m.index + 1; expectItem = true; }
        else if (depth === 1 && tok === ']') arrClose = m.index;
      }
    }
  }
  chunks.push(text.slice(last));
  if (arrOpen < 0 || arrClose < 0 || spans.some(s => s.end < 0)) return null;
  return { masked: chunks.join(''), arrOpen, arrClose, spans };
}

// Plan from the original values and account for the exact raw UTF-8 spans.
// Long strings can carry tool IDs or existing summaries and must not be masked
// for selection. droppedText has one entry per omitted run.
export function planRawSplice(text, inputKey, options = {}) {
  const indexed = maskAndIndex(text, inputKey);
  if (!indexed || !indexed.spans.length) return null;
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const items = body[inputKey];
  if (!Array.isArray(items) || items.length !== indexed.spans.length) return null;
  const itemBytes = indexed.spans.map(s => byteLen(text.slice(s.start, s.end)));
  const emptyOverheadBytes = byteLen(text.slice(0, indexed.arrOpen + 1)) + byteLen(text.slice(indexed.arrClose));
  const plan = compactionPlan(body, options.limit ?? 180, {
    ...options, inputKey, itemBytes, emptyOverheadBytes,
    totalBodyBytes: byteLen(text),
  });
  if (!plan) return null;
  return {
    indexed, plan,
    droppedText: plan.droppedRuns.map(({ start, end }) => text.slice(indexed.spans[start].start, indexed.spans[end].end)),
  };
}

// Rebuild the body from original raw spans only: kept items stay byte-identical,
// each omitted run disappears whole and its summary occupies exactly one slot.
export function applyRawSplice(text, { indexed, plan }, summaries) {
  if (summaries.length !== plan.droppedRuns.length) throw compactionBudgetError('summary count does not match omitted history');
  const parts = [];
  let runIndex = 0;
  for (let i = 0; i < indexed.spans.length; i++) {
    const run = plan.droppedRuns[runIndex];
    if (run?.start === i) {
      parts.push(summaries[runIndex++]);
      i = run.end;
    } else {
      parts.push(text.slice(indexed.spans[i].start, indexed.spans[i].end));
    }
  }
  return text.slice(0, indexed.arrOpen + 1) + parts.join(',') + text.slice(indexed.arrClose);
}

// Locate a ROOT object's field span ("key": value) in raw JSON text, or null.
export function rootFieldSpan(text, field) {
  const re = new RegExp(JSON_TOKEN_RE.source, 'g');
  let depth = 0, m;
  while ((m = re.exec(text)) !== null) {
    const tok = m[0];
    if (tok[0] === '"') {
      if (depth !== 1) continue;
      let j = re.lastIndex;
      while (j < text.length && isWs(text[j])) j++;
      if (text[j] !== ':' || tok.slice(1, -1) !== field) continue;
      let v = j + 1;
      while (v < text.length && isWs(text[v])) v++;
      if (text[v] === '"') {
        let k = v + 1;
        while (k < text.length && text[k] !== '"') { if (text[k] === '\\') k++; k++; }
        return { start: m.index, end: k + 1 };
      }
      if (text[v] === '{' || text[v] === '[') {
        let d = 0, mm;
        re.lastIndex = v;
        while ((mm = re.exec(text)) !== null) {
          const c = mm[0];
          if (c === '{' || c === '[') d++;
          else if (c === '}' || c === ']') { d--; if (d === 0) return { start: m.index, end: mm.index + 1 }; }
        }
        return null;
      }
      let k = v;
      while (k < text.length && text[k] !== ',' && text[k] !== '}') k++;
      return { start: m.index, end: k };
    }
    if (tok === '{' || tok === '[') depth++;
    else depth--;
  }
  return null;
}

export function removeRootField(text, field) {
  const span = rootFieldSpan(text, field);
  if (!span) return text;
  let j = span.end;
  while (j < text.length && isWs(text[j])) j++;
  if (text[j] === ',') return text.slice(0, span.start) + text.slice(j + 1);
  let i = span.start - 1;
  while (i >= 0 && isWs(text[i])) i--;
  if (text[i] === ',') return text.slice(0, i) + text.slice(span.end);
  return text.slice(0, span.start) + text.slice(span.end);
}

// Claude compaction-summary guard for raw bodies: remove root tools fields
// and force tool_choice "none" without parsing the full body.
export function stripToolsForSummary(text) {
  let out = removeRootField(removeRootField(text, 'tools'), 'parallel_tool_calls');
  const span = rootFieldSpan(out, 'tool_choice');
  if (span) {
    const colon = out.indexOf(':', span.start);
    let v = colon + 1;
    while (v < out.length && isWs(out[v])) v++;
    out = out.slice(0, v) + '"none"' + out.slice(span.end);
  } else {
    const open = out.indexOf('{');
    if (open === -1) return out;
    let j = open + 1;
    while (j < out.length && isWs(out[j])) j++;
    out = out[j] === '}'
      ? out.slice(0, open + 1) + '"tool_choice":"none"' + out.slice(open + 1)
      : out.slice(0, open + 1) + '"tool_choice":"none",' + out.slice(open + 1);
  }
  return out;
}
