// Conversation compaction planning: pure functions over request history.
// Preserves leading system/developer items, first + latest user turns, and
// whole tool transactions (including adjacent signed reasoning items).
const byteLen = value => Buffer.byteLength(String(value ?? ''), 'utf8');

export function toolRefs(item) {
  const refs = [];
  if (!item || typeof item !== 'object') return refs;
  if (['function_call', 'custom_tool_call'].includes(item.type) && item.call_id) refs.push(['call', item.call_id]);
  if (['function_call_output', 'custom_tool_call_output'].includes(item.type) && item.call_id) refs.push(['result', item.call_id]);
  if (Array.isArray(item.tool_calls)) for (const tc of item.tool_calls) if (tc?.id) refs.push(['call', tc.id]);
  if (item.role === 'tool' && item.tool_call_id) refs.push(['result', item.tool_call_id]);
  for (const c of Array.isArray(item.content) ? item.content : []) {
    if (c?.type === 'tool_use' && c.id) refs.push(['call', c.id]);
    if (c?.type === 'tool_result' && c.tool_use_id) refs.push(['result', c.tool_use_id]);
  }
  return refs;
}

export function transactionInfo(input) {
  const open = new Map(), spans = [], unmatched = new Set();
  input.forEach((item, index) => {
    for (const [kind, id] of toolRefs(item)) {
      if (kind === 'call') {
        if (open.has(id)) unmatched.add(open.get(id).start);
        let start = index;
        while (start > 0 && input[start - 1]?.type === 'reasoning') start--;
        open.set(id, { start, call: index });
      } else if (open.has(id)) { spans.push([open.get(id).start, index]); open.delete(id); }
      else unmatched.add(index);
    }
  });
  for (const entry of open.values()) { unmatched.add(entry.start); unmatched.add(entry.call); }
  return { spans, unmatched };
}

export const isUserRequest = item => item?.role === 'user' && !toolRefs(item).length &&
  (typeof item.content === 'string' || Array.isArray(item.content));

function isUsableToolId(value) {
  return typeof value === 'string' && value && value !== 'undefined' && value !== 'null';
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

// Single-pass byte accounting (item sizes computed once) instead of
// re-stringifying the whole body per cut candidate like the local relay.
// options.itemBytes lets the raw-text path supply exact UTF-8 spans without
// parsing full item payloads.
export function compactionPlan(body, limit, options = {}) {
  const inputKey = options.inputKey || 'input';
  const input = body[inputKey];
  if (!Array.isArray(input) || inputKey === 'input' && (body.previous_response_id || input.some(it => it?.type === 'item_reference'))) return null;
  const maxBytes = options.maxBodyBytes || Infinity;
  // Cheap pre-check (hot path): caller supplies the exact raw byte total, so
  // no per-item stringify is needed when the body already fits.
  if (!options.force && input.length <= limit && options.totalBodyBytes !== undefined && options.totalBodyBytes <= maxBytes) return null;
  const sizes = input.map((item, i) => options.itemBytes?.[i] ?? byteLen(JSON.stringify(item)));
  const emptyOverhead = options.emptyOverheadBytes ?? byteLen(JSON.stringify({ ...body, [inputKey]: [] }));
  const bytesOfIndices = indices => emptyOverhead + indices.reduce((sum, i) => sum + sizes[i], 0) + Math.max(0, indices.length - 1);
  if (!options.force && input.length <= limit && bytesOfIndices(input.map((_, i) => i)) <= maxBytes) return null;
  if (options.force) limit = Math.max(3, Math.min(limit, Math.ceil(input.length / 2)));
  const mandatory = new Set();
  input.forEach((item, index) => { if (options.preserveItems?.has(item) || options.generatedSummaries?.has(item)) mandatory.add(index); });
  const isCurrentUserCandidate = item => isUserRequest(item) && !options.generatedSummaries?.has(item);
  let leading = 0;
  while (leading < input.length && ['system', 'developer'].includes(input[leading]?.role)) mandatory.add(leading++);
  const firstUser = input.findIndex(isCurrentUserCandidate);
  if (options.preserveFirstUserTurn !== false && firstUser >= 0) mandatory.add(firstUser);
  let latestUser = -1;
  for (let i = input.length - 1; i >= 0; i--) if (isCurrentUserCandidate(input[i])) { latestUser = i; break; }
  if (latestUser >= 0) mandatory.add(latestUser);
  if (options.preserveAllUserTurns) {
    for (let i = 0; i < input.length; i++) {
      if (mandatory.size >= limit - 1) break;
      if (isCurrentUserCandidate(input[i])) mandatory.add(i);
    }
  }
  const { spans, unmatched } = transactionInfo(input);
  for (const index of unmatched) mandatory.add(index);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [a, b] of spans) if (mandatory.has(a) || mandatory.has(b)) {
      for (let i = a; i <= b; i++) if (!mandatory.has(i)) { mandatory.add(i); changed = true; }
    }
  }
  // Always preserve the latest tool transaction and everything after it
  // (parity with local relay; prevents identical-forwarded-body loops).
  const lastSpan = spans.length ? spans[spans.length - 1] : null;
  const latestTransactionItems = new Set();
  let tailProtectStart = input.length - 1;
  if (lastSpan) {
    let batchStart=lastSpan[0];
    while(batchStart<=lastSpan[1] && input[batchStart]?.type==='reasoning') batchStart++;
    while(batchStart>0 && ['function_call','custom_tool_call'].includes(input[batchStart-1]?.type)) batchStart--;
    let batchCallEnd=batchStart;
    while(batchCallEnd<input.length && ['function_call','custom_tool_call'].includes(input[batchCallEnd]?.type)) batchCallEnd++;
    const calls=Array.from({length:Math.max(0,batchCallEnd-batchStart)},(_,k)=>batchStart+k),results=[];
    let cleanBatch=true;
    for(let i=batchCallEnd;i<=lastSpan[1];i++) {
      if(['function_call_output','custom_tool_call_output'].includes(input[i]?.type)) results.push(i);
      else if(input[i]?.type!=='reasoning') cleanBatch=false;
    }
    const batchEnd=results.at(-1);
    const batchIds=new Set(calls.map(i=>input[i].call_id)), resultIds=new Set(results.map(i=>input[i].call_id));
    const isParallelBatch=calls.length>1 && mandatory.size+calls.length*2<=limit-1 && batchStart!=null && batchEnd!=null &&
      calls.every((i,k)=>i===batchStart+k) && results.every((i,k)=>i===batchEnd-results.length+1+k) &&
      cleanBatch && calls.every(i=>resultIds.has(input[i].call_id)) && batchIds.size===calls.length && resultIds.size===calls.length &&
      input.slice(batchStart,batchEnd+1).every(item=>['function_call','custom_tool_call','function_call_output','custom_tool_call_output','reasoning'].includes(item?.type));
    const contiguousBatch=calls.length>1 && batchStart!=null && batchEnd!=null && calls.every((i,k)=>i===batchStart+k) &&
      results.length===calls.length && results.every((i,k)=>i===results[0]+k) && cleanBatch &&
      calls.every(i=>resultIds.has(input[i].call_id)) && batchIds.size===calls.length && resultIds.size===calls.length;
    if(contiguousBatch && mandatory.size+calls.length*2>limit-1) {
      const keepId=input[results.at(-1)]?.call_id;
      for(let n=spans.length-1;n>=0;n--) {
        const [a,b]=spans[n],result=input[b],callIndex=input.findIndex((item,index)=>index>=a&&index<b&&item?.call_id===result?.call_id&&['function_call','custom_tool_call'].includes(item?.type));
        if(callIndex>=batchStart&&callIndex<batchCallEnd&&result?.call_id!==keepId) spans.splice(n,1);
      }
    }
    if(isParallelBatch) for(let i=batchStart;i<=batchEnd;i++) latestTransactionItems.add(i);
    else {
      const latestResult=results.at(-1);
      const callIdx=latestResult==null?null:[...input.slice(0,latestResult)].map((item,i)=>item?.call_id===input[latestResult]?.call_id&&['function_call','custom_tool_call'].includes(item?.type)?i:-1).filter(i=>i>=0).at(-1);
      for(const i of [callIdx,latestResult]) if(i!=null) latestTransactionItems.add(i);
      if(callIdx!=null){let reasoningStart=callIdx;while(reasoningStart>0&&reasoningStart>callIdx-4&&input[reasoningStart-1]?.type==='reasoning')reasoningStart--;for(let i=reasoningStart;i<callIdx;i++)latestTransactionItems.add(i);}
    }
    let callIdx=calls.length ? calls[0] : lastSpan[0];
    let s=callIdx;
    while(s>0 && s>callIdx-4 && input[s-1]?.type==='reasoning') s--;
    tailProtectStart = Math.max(s, input.length - 16);
  }
  for (let i = tailProtectStart; i < input.length; i++) mandatory.add(i);
  for (const index of latestTransactionItems) mandatory.add(index);
  {
    const essential = new Set();
    for (let i = 0; i < leading; i++) essential.add(i);
    if (latestUser >= 0) essential.add(latestUser);
    for (let i = tailProtectStart; i < input.length; i++) essential.add(i);
    // Keep the latest call/result pair even when overlapping parallel spans
    // expand closure across old history and the fallback tier prunes it.
    for (const index of latestTransactionItems) essential.add(index);
    input.forEach((item, index) => { if (options.preserveItems?.has(item) && index !== firstUser) essential.add(index); });
    const unmatchedOldest = [...unmatched].filter(i => mandatory.has(i) && !essential.has(i)).sort((a, b) => a - b);
    const userOldest = [...mandatory].filter(i => !essential.has(i) && isCurrentUserCandidate(input[i]) && i !== firstUser).sort((a, b) => a - b);
    const queue = [...unmatchedOldest, ...userOldest.filter(i => !unmatchedOldest.includes(i))];
    if (firstUser >= 0 && mandatory.has(firstUser) && !essential.has(firstUser)) queue.push(firstUser);
    let qi = 0;
    while ((mandatory.size > limit - 1 || bytesOfIndices([...mandatory]) > maxBytes) && qi < queue.length) {
      mandatory.delete(queue[qi++]);
    }
    // Fallback tier (parity with local relay): degrade any remaining
    // non-essential mandatory items oldest-first in whole-span groups, so
    // closure explosions cannot leave mandatory over limit with no queue.
    if (mandatory.size > limit - 1 || bytesOfIndices([...mandatory]) > maxBytes) {
      const queued = new Set(queue);
      const spanOf = new Map();
      for (const [a, b] of spans) for (let i = a; i <= b; i++) if (!spanOf.has(i)) spanOf.set(i, [a, b]);
      const seenSpan = new Set();
      const rest = [...mandatory].filter(i => !queued.has(i) && !essential.has(i)).sort((x, y) => x - y);
      for (const i of rest) {
        if (!(mandatory.size > limit - 1 || bytesOfIndices([...mandatory]) > maxBytes)) break;
        const sp = spanOf.get(i);
        if (sp) {
          const k = sp[0] + ':' + sp[1];
          if (seenSpan.has(k)) continue;
          seenSpan.add(k);
          for (let j = sp[0]; j <= sp[1]; j++) if (!essential.has(j)) mandatory.delete(j);
        } else {
          mandatory.delete(i);
        }
      }
    }
  }
  // Span pruning can remove part of an overlapping batch; restore the latest
  // call/result pair (and adjacent signed reasoning) explicitly.
  for (const index of latestTransactionItems) mandatory.add(index);
  if (bytesOfIndices([...mandatory]) > maxBytes) {
    const error = new Error(`The preserved prompt, latest user request, and latest tool transaction exceed the compaction size limit (bytes=${bytesOfIndices([...mandatory])} maxBytes=${maxBytes}). Compact the conversation in the client or increase the configured limit.`);
    error.code = 'relay_context_too_large';
    error.status = 413;
    throw error;
  }
  const protectedStart = input.length - 1;
  const budget = Math.max(1, limit - mandatory.size - 1);
  let cut = Math.max(leading, input.length - budget);
  const safeCut = candidate => {
    let moved;
    do {
      moved = false;
      for (const [a, b] of spans) if (a < candidate && b >= candidate && !mandatory.has(a)) { candidate = b + 1; moved = true; }
    } while (moved);
    return candidate;
  };
  const keptIndices = candidate => input.map((_, i) => i).filter(i => mandatory.has(i) || i >= candidate);
  cut = safeCut(cut);
  if (cut > protectedStart) {
    cut = protectedStart;
    let moved;
    do {
      moved = false;
      for (const [a, b] of spans) if (a < cut && b >= cut && !mandatory.has(a)) { cut = a; moved = true; }
    } while (moved);
  }
  let keptIdx = keptIndices(cut);
  while (bytesOfIndices(keptIdx) > maxBytes && cut < protectedStart) {
    const next = safeCut(cut + 1);
    if (next > protectedStart) break;
    cut = next;
    keptIdx = keptIndices(cut);
  }
  while (keptIdx.length + 1 > limit) {
    let nextCut = -1;
    for (let i = cut + 1; i <= protectedStart; i++) if (isCurrentUserCandidate(input[i])) { nextCut = i; break; }
    if (nextCut === -1) {
      if (cut >= protectedStart) break;
      const jumped = safeCut(cut + 1);
      cut = jumped > protectedStart ? protectedStart : Math.max(jumped, cut + 1);
    } else {
      cut = nextCut;
    }
    keptIdx = keptIndices(cut);
  }
  if (keptIdx.length + 1 > limit) {
    const error = new Error(`The preserved prompt, latest user request, tools, and complete tool transactions exceed the compaction limit (kept=${keptIdx.length + 1} limit=${limit} mandatory=${mandatory.size} bytes=${bytesOfIndices(keptIdx)} maxBytes=${maxBytes}). Compact the conversation in the client or increase the configured limit.`);
    error.code = 'relay_context_too_large';
    error.status = 413;
    throw error;
  }
  if (bytesOfIndices(keptIdx) > maxBytes) {
    const error = new Error(`The preserved prompt, latest user request, and latest tool transaction exceed the compaction size limit (bytes=${bytesOfIndices(keptIdx)} maxBytes=${maxBytes}). Compact the conversation in the client or increase the configured limit.`);
    error.code = 'relay_context_too_large';
    error.status = 413;
    throw error;
  }
  {
    // Only repair outputs orphaned BY THE CUT (call existed originally but
    // was dropped); pre-existing unmatched outputs are preserved verbatim.
    const collectCallIds = items => {
      const ids = new Set();
      for (const it of items) {
        if ((it?.type === 'function_call' || it?.type === 'custom_tool_call') && it.call_id) ids.add(it.call_id);
        if (Array.isArray(it?.tool_calls)) for (const tc of it.tool_calls) if (tc?.id) ids.add(tc.id);
        if (Array.isArray(it?.content)) for (const c of it.content) if (c?.type === 'tool_use' && c.id) ids.add(c.id);
      }
      return ids;
    };
    const keptCallIds = collectCallIds(keptIdx.map(i => input[i]));
    const originalCallIds = collectCallIds(input);
    const orphanedByCut = id => id && originalCallIds.has(id) && !keptCallIds.has(id);
    const isOrphanOutput = it => {
      if ((it?.type === 'function_call_output' || it?.type === 'custom_tool_call_output') && orphanedByCut(it.call_id)) return true;
      if (it?.role === 'tool' && orphanedByCut(it.tool_call_id)) return true;
      if (Array.isArray(it?.content) && it.content.some(c => c?.type === 'tool_result' && orphanedByCut(c.tool_use_id))) return true;
      return false;
    };
    keptIdx = keptIdx.filter(i => !isOrphanOutput(input[i]));
  }
  const keptSet = new Set(keptIdx);
  const dropped = input.filter((_, i) => !keptSet.has(i));
  if (!dropped.length) return null;
  const allIndices = input.map((_, i) => i);
  return {
    prefix: input.filter((_, i) => keptSet.has(i) && i < cut),
    tail: input.filter((_, i) => keptSet.has(i) && i >= cut),
    dropped, originalItems: input.length,
    prefixIndices: allIndices.filter(i => keptSet.has(i) && i < cut),
    tailIndices: allIndices.filter(i => keptSet.has(i) && i >= cut),
    droppedIndices: allIndices.filter(i => !keptSet.has(i)),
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
  let arrOpen = -1, arrClose = -1, expectItem = false;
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
      if (depth === 1 && isKey) lastKey = tok.slice(1, -1);
      chunks.push(isKey || tok.length - 2 <= 160 ? tok : '""');
      continue;
    }
    chunks.push(tok);
    if (tok === '{' || tok === '[') {
      if (arrOpen < 0 && depth === 1 && tok === '[' && lastKey === inputKey) { arrOpen = m.index; expectItem = true; }
      else if (arrOpen >= 0 && depth === 2) {
        if (expectItem && tok === '{') { spans.push({ start: m.index, end: -1 }); expectItem = false; }
        else if (expectItem) return null; // primitive/array root item: fail closed
      }
      depth++;
    } else {
      depth--;
      if (arrOpen >= 0) {
        if (depth === 2 && tok === '}') { spans[spans.length - 1].end = m.index + 1; expectItem = true; }
        else if (depth === 1 && tok === ']') arrClose = m.index;
      }
    }
  }
  chunks.push(text.slice(last));
  if (arrOpen < 0 || arrClose < 0 || spans.some(s => s.end < 0)) return null;
  return { masked: chunks.join(''), arrOpen, arrClose, spans };
}

// Plan a splice without parsing the full body: one native masking pass yields
// a tiny JSON skeleton that the transaction-aware compactionPlan can reason
// about, while exact raw span sizes feed its byte accounting. Returns
// { indexed, plan, droppedText } or null (fail closed).
export function planRawSplice(text, inputKey, options = {}) {
  const indexed = maskAndIndex(text, inputKey);
  if (!indexed || !indexed.spans.length) return null;
  let maskedBody;
  try { maskedBody = JSON.parse(indexed.masked); } catch { return null; }
  if (!maskedBody || typeof maskedBody !== 'object' || Array.isArray(maskedBody)) return null;
  const items = maskedBody[inputKey];
  if (!Array.isArray(items) || items.length !== indexed.spans.length) return null;
  const itemBytes = indexed.spans.map(s => s.end - s.start);
  const totalItems = itemBytes.reduce((a, b) => a + b, 0);
  const emptyOverheadBytes = Math.max(0, text.length - totalItems - Math.max(0, indexed.spans.length - 1));
  const plan = compactionPlan(maskedBody, options.limit || 180, {
    ...options, inputKey, itemBytes, emptyOverheadBytes,
    totalBodyBytes: text.length, preserveItems: new Set(),
  });
  if (!plan) return null;
  return {
    indexed, plan,
    droppedText: plan.droppedIndices.map(i => text.slice(indexed.spans[i].start, indexed.spans[i].end)).join('\n'),
  };
}

// Rebuild the body from original raw spans only: kept items stay byte-identical,
// dropped items disappear whole, and the summary occupies one item slot.
export function applyRawSplice(text, { indexed, plan }, summaryItemJson) {
  const parts = [];
  for (const i of plan.prefixIndices) parts.push(text.slice(indexed.spans[i].start, indexed.spans[i].end));
  parts.push(summaryItemJson);
  for (const i of plan.tailIndices) parts.push(text.slice(indexed.spans[i].start, indexed.spans[i].end));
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
