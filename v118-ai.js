/* v1.18: resumable AI module jobs, preview/apply/undo, and module management. */
(function () {
  'use strict';
  var B = window.__railV118Bridge;
  var R = window.RailAI;
  var V = window.V118 || (window.V118 = {});
  if (!B) return;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var E = B.esc;
  var TASKS_KEY = 'rail_v118_ai_tasks_v1';
  var BATCH = 18;
  var tasks = {};
  var activeRuns = {};
  var doneTimers = {};
  var retryBase = 600;

  function nowMs() { return Date.now(); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function bankById(id) { return (B.store.imports || []).filter(function (b) { return b.id === id; })[0] || null; }
  function qById(id) { return B.Q_BY_ID.get(id); }
  function moduleOf(q) { return String(q && q.module || '').trim(); }
  function getTasks() { return tasks; }
  var GRANULARITIES = {
    fine: { label: '精细划分', tip: '按细分知识点拆分，适合复习细查；题库越大模块越多，但不会无限膨胀。' },
    balanced: { label: '大致划分', tip: '按主要知识领域归类，在细致程度和模块数量之间取平衡。' },
    coarse: { label: '粗略划分', tip: '只按大的业务领域分组，适合快速刷专题或题量特别大的题库。' }
  };
  function normalizeGranularity(v) { return v === 'fine' || v === 'coarse' ? v : 'balanced'; }
  function getGranularity() { return normalizeGranularity(B.store && B.store.settings && B.store.settings.aiGranularity); }
  function setGranularity(v) {
    var g = normalizeGranularity(v);
    if (!B.store.settings) B.store.settings = {};
    B.store.settings.aiGranularity = g;
    if (B.saveStore) B.saveStore();
    $$('[data-v118-granularity]').forEach(function (sel) { sel.value = g; });
    renderAll();
    return g;
  }
  function moduleCapFor(total, granularity) {
    var n = Math.max(1, Number(total) || 0), g = normalizeGranularity(granularity), root = Math.sqrt(n), cap;
    if (g === 'fine') cap = Math.round(root * 0.75);
    else if (g === 'coarse') cap = Math.round(root * 0.25);
    else cap = Math.round(root * 0.5);
    if (g === 'fine') return Math.max(3, Math.min(24, cap));
    if (g === 'coarse') return Math.max(2, Math.min(6, cap));
    return Math.max(3, Math.min(12, cap));
  }
  function nearestKnownModule(name, known) {
    if (!known || !known.length) return '未分类';
    name = cleanModuleName(name);
    var best = known[0], bestScore = -1;
    (known || []).forEach(function (cand) {
      var score = 0, seen = {};
      for (var i = 0; i < name.length; i++) {
        var ch = name.charAt(i);
        if ('的与和及类等其它'.indexOf(ch) >= 0) continue;
        if (cand.indexOf(ch) >= 0 && !seen[ch]) { seen[ch] = 1; score++; }
      }
      if (score > bestScore) { bestScore = score; best = cand; }
    });
    return best;
  }
  function knownModulesFromBank(bank, extra) {
    var set = {}, out = [];
    function add(n) { n = cleanModuleName(n); if (n && !set[n]) { set[n] = 1; out.push(n); } }
    (extra || []).forEach(add);
    ((bank && bank.questions) || []).slice().sort(function (a, b) {
      var ca = (B.store.answered || {})[a.id], cb = (B.store.answered || {})[b.id];
      return (cb ? 1 : 0) - (ca ? 1 : 0);
    }).forEach(function (q) { if (moduleOf(q)) add(moduleOf(q)); });
    return out.slice(0, 30);
  }
  function saveTasks() {
    try { localStorage.setItem(TASKS_KEY, JSON.stringify(tasks)); } catch (e) {}
  }
  function restoreTasks() {
    try {
      var raw = JSON.parse(localStorage.getItem(TASKS_KEY) || '{}') || {};
      tasks = {};
      Object.keys(raw).forEach(function (id) {
        var t = raw[id]; if (!t || !t.bankId) return;
        t.remaining = Array.isArray(t.remaining) ? t.remaining : [];
        t.total = Number(t.total) || 0; t.done = Number(t.done) || 0;
        t.granularity = normalizeGranularity(t.granularity);
        t.moduleCap = Number(t.moduleCap) || moduleCapFor(t.total, t.granularity);
        if (t.phase === 'running') {
          t.phase = 'paused'; t.autoResume = true; t.error = '';
          t.updatedAt = nowMs();
        } else if (t.phase === 'paused' || t.phase === 'pause-requested') {
          // A pause was explicitly requested: do not auto-resume it after reopening.
          t.phase = 'paused'; t.autoResume = false;
          if (typeof t.updatedAt === 'number') t.updatedAt = nowMs();
        }
        tasks[id] = t;
      });
      saveTasks();
    } catch (e) { tasks = {}; }
  }

  /* ---------------- AI response parsing ---------------- */
  function parseJsonLoose(text) {
    var t = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
    var f = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (f) t = f[1].trim();
    try { return JSON.parse(t); } catch (e) {}
    var start = t.search(/[\[{]/);
    if (start < 0) throw new Error('AI 没有返回可识别的 JSON');
    var stack = [], inStr = false, esc = false, end = -1;
    for (var i = start; i < t.length; i++) {
      var c = t[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
      else if (c === '}' || c === ']') {
        if (stack.length && stack[stack.length - 1] === c) { stack.pop(); if (!stack.length) { end = i; break; } }
      }
    }
    var cand = end >= 0 ? t.slice(start, end + 1) : t.slice(start);
    try { return JSON.parse(cand); } catch (e) {
      try { return JSON.parse(cand.replace(/,\s*([}\]])/g, '$1')); } catch (e2) {}
    }
    throw new Error('AI 返回的内容不是合法 JSON');
  }
  function cleanModuleName(v) {
    var s = String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/^知识点模块\s*[:：]\s*/, '').replace(/^模块\s*[:：]\s*/, '').trim();
    s = s.replace(/^[#*\-\d.、\s]+/, '').trim();
    s = s.replace(/^[「『“"'《【\[]+/, '').replace(/[」』”"'》】\]]+$/, '').trim();
    if (s.length > 24) s = s.slice(0, 24);
    if (/^(无|空|none|null|undefined)$/i.test(s)) return '';
    return s;
  }
  function coerceModuleList(parsed) {
    var arr = null;
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && typeof parsed === 'object') {
      var keys = ['modules', 'knowledgeModules', 'topics', 'items', 'data', 'result'];
      for (var i = 0; i < keys.length; i++) if (Array.isArray(parsed[keys[i]])) { arr = parsed[keys[i]]; break; }
      if (!arr && typeof parsed.modules === 'object') arr = Object.keys(parsed.modules);
    }
    if (!arr) return [];
    var out = [], seen = {};
    arr.forEach(function (it) {
      var n = cleanModuleName(typeof it === 'string' ? it : (it && (it.name || it.module || it.title || it.label)));
      if (n && !seen[n]) { seen[n] = 1; out.push(n); }
    });
    return out.slice(0, 30);
  }
  function coerceAssignments(parsed) {
    var out = {};
    function put(id, val) {
      id = String(id == null ? '' : id).trim();
      if (!id) return;
      var key = id.toLowerCase();
      if (!/^q\d+$/.test(key)) key = id;
      var n = cleanModuleName(val);
      if (n) out[key] = n;
    }
    function rec(p) {
      if (!p) return;
      if (Array.isArray(p)) {
        p.forEach(function (it) {
          if (!it || typeof it !== 'object') return;
          var id = it.id != null ? it.id : (it.qid != null ? it.qid : (it.q != null ? it.q : it.questionId));
          var m = it.module != null ? it.module : (it.m != null ? it.m : (it.name != null ? it.name : it.knowledgeModule));
          put(id, m);
        });
        return;
      }
      if (typeof p !== 'object') return;
      var keys = ['assignments', 'items', 'results', 'questions', 'data', 'list'];
      for (var i = 0; i < keys.length; i++) if (Array.isArray(p[keys[i]])) { rec(p[keys[i]]); return; }
      ['modules', 'groups'].forEach(function (k) {
        if (Array.isArray(p[k])) p[k].forEach(function (g) {
          if (!g || typeof g !== 'object') return;
          var name = cleanModuleName(g.name || g.module || g.title || g.label || '');
          if (!name) return;
          (g.ids || []).forEach(function (id) { put(id, name); });
        });
      });
      var found = Object.keys(out).length > 0;
      if (!found) Object.keys(p).forEach(function (k) {
        if (/^q\d+$/i.test(k) && typeof p[k] === 'string') put(k, p[k]);
        else if (p[k] && typeof p[k] === 'object' && !Array.isArray(p[k])) {
          var mm = p[k].module != null ? p[k].module : (p[k].m != null ? p[k].m : p[k].name);
          if (mm != null) put(k, mm);
        }
      });
    }
    rec(parsed);
    return out;
  }
  function moduleItemText(q, localId) {
    var stem = String(q.stem || '').replace(/\s+/g, ' ').trim();
    if (stem.length > 300) stem = stem.slice(0, 300) + '…';
    var opts = Array.isArray(q.opts) ? q.opts.map(function (o, i) {
      return String.fromCharCode(65 + i) + '. ' + String(o == null ? '' : o).replace(/\s+/g, ' ').trim();
    }).filter(function (x) { return x.length > 3; }).join(' ') : '';
    if (opts.length > 260) opts = opts.slice(0, 260) + '…';
    return '[' + localId + '] ' + stem + (opts ? '\n  选项：' + opts : '');
  }
  function ensureConfigured() {
    if (!R || typeof R.complete !== 'function') throw new Error('AI 接口尚未就绪，请刷新页面后重试');
    if (typeof R.isConfigured === 'function' && !R.isConfigured()) throw new Error('还没有配置 AI 接口。请先打开 AI 面板 → 设置，填写 API Key 并保存。');
  }
  async function askTaxonomy(bank, granularity, total) {
    var all = (bank.questions || []).filter(function (q) { return q && q.stem; });
    if (!all.length) return [];
    var g = normalizeGranularity(granularity || getGranularity());
    var cap = moduleCapFor(total || all.length, g);
    var sample = all.slice().sort(function (a, b) { return a.n - b.n; });
    var step = Math.max(1, Math.floor(sample.length / 80));
    var picked = [];
    for (var i = 0; i < sample.length && picked.length < 80; i += step) picked.push(sample[i]);
    var rows = picked.map(function (q, i) {
      var stem = String(q.stem || '').replace(/\s+/g, ' ').slice(0, 150);
      return '[' + (i + 1) + '] ' + stem;
    }).join('\n');
    var level = g === 'fine' ? '精细划分：尽量拆到具体的细分知识点，让每个模块主题集中，但同一小知识点不要重复建模。' :
      (g === 'coarse' ? '粗略划分：只按大的业务领域或核心知识板块分组，把相近的小知识点合并到同一大模块，宁少勿多。' :
        '大致划分：按主要知识领域归类，既不要只分两三个大块，也不要把每个小知识点都单独列成模块。');
    var sys = '你是铁路货运考试教研老师。请为下面这组来自同一题库的题目设计一套知识点模块名称。要求：\n1. 名称简短、具体、指向明确，一般 2~12 个汉字，覆盖该题库的主要知识点；\n2. 模块之间尽量互不重叠，不要使用“其他”“综合”“基础知识”这类空泛名称；\n3. 当前采用【' + level + '】，尽量让模块数量落在 ' + Math.max(1, Math.min(cap, Math.max(2, Math.round(cap * 0.6)))) + '~' + cap + ' 个之间，最多绝不超过 ' + cap + ' 个；\n4. 这个题库共有 ' + (total || all.length) + ' 道题，模块数量必须适合该题量，不要因为题多就过度拆碎；\n5. 只输出 JSON，格式：{"modules":["模块名1","模块名2"]}，不要额外解释。';
    var text = await R.complete([{ role: 'system', content: sys }, { role: 'user', content: rows }], { maxTokens: 1600, temperature: 0.1, timeoutMs: 120000 });
    return coerceModuleList(parseJsonLoose(text)).slice(0, cap);
  }
  async function askBatch(batch, known, options) {
    known = (known || []).filter(function (x) { return cleanModuleName(x); });
    var maxNew = options && isFinite(Number(options.maxNew)) ? Math.max(0, Math.floor(Number(options.maxNew))) : 30;
    var localToQ = {}, lines = [];
    batch.forEach(function (q, i) { var lid = 'q' + (i + 1); localToQ[lid] = q; lines.push(moduleItemText(q, lid)); });
    var rule = maxNew <= 0 && known.length ?
      '1. 本次只能从【已有知识点模块】列表中逐字选择一个最合适的名称，禁止创建任何新名称；即使没有完全贴切的，也选范围最接近的一个；' :
      '1. 优先逐字复用【已有知识点模块】中的名称，不要因为语序或同义词而新造名称；\n2. 只有已有模块都不能准确描述该题时才创建简短（2~12 个汉字）、具体的新模块名；本次最多允许创建 ' + maxNew + ' 个不同的新模块，达到上限后必须复用已有名称；';
    var sys = '你是铁路货运考试的知识点分类助手。请把每道题归入一个最合适、具体的知识点模块。要求：\n' + rule + '\n3. 避免使用“其他”“综合”等空泛名称；\n4. 必须覆盖所有题目，每题只归一个模块；\n5. 只输出 JSON 数组，格式：[{"id":"q1","module":"模块名称"}]，不要解释。';
    var user = '【已有知识点模块（优先逐字复用）】\n' + (known && known.length ? known.join('｜') : '（暂无，请自行拟订合适模块）') + '\n\n【待分类题目】\n' + lines.join('\n');
    var text = await R.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 4096, temperature: 0.1, timeoutMs: 120000 });
    var parsed = coerceAssignments(parseJsonLoose(text));
    var out = {};
    var fresh = {};
    Object.keys(parsed).forEach(function (lid) {
      var name = cleanModuleName(parsed[lid]);
      if (name && known.indexOf(name) < 0) fresh[name] = 1;
    });
    var freshNames = Object.keys(fresh);
    var allowedFresh = {};
    freshNames.slice(0, maxNew).forEach(function (n) { allowedFresh[n] = 1; });
    var needFallback = {};
    freshNames.slice(maxNew).forEach(function (n) { needFallback[n] = 1; });
    Object.keys(parsed).forEach(function (lid) {
      var q = localToQ[lid] || localToQ[lid.toUpperCase()];
      if (!q) return;
      var name = cleanModuleName(parsed[lid]);
      if (!name) return;
      if (needFallback[name]) name = nearestKnownModule(name, known);
      out[q.id] = name;
    });
    return out;
  }
  async function callBatchWithRetry(batch, known, task) {
    var map = {}, lastErr = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      if (task && task.phase !== 'running') break;
      try {
        var allowNew = task && task.moduleCap ? Math.max(0, task.moduleCap - known.length) : 30;
        var got = await askBatch(batch, known, { maxNew: allowNew });
        Object.keys(got).forEach(function (id) { map[id] = got[id]; });
        if (Object.keys(map).length === batch.length) return map;
        lastErr = new Error('AI 返回的归类不完整，正在重试');
      } catch (e) { lastErr = e; }
      // A pause/cancel requested during a failed request must not wait for the
      // remaining automatic retries. A successful complete batch returned
      // above is still applied, so "pause after this batch" remains accurate.
      if (task && task.phase !== 'running') break;
      if (attempt < 2) {
        await sleep(retryBase * Math.pow(2, attempt));
        if (task && task.phase !== 'running') break;
      }
    }
    if (task && task.phase !== 'running') {
      throw lastErr || new Error(task.phase === 'canceled' ? 'AI 划分已取消' : 'AI 划分已暂停');
    }
    if (Object.keys(map).length === batch.length) return map;
    if (Object.keys(map).length > 0) {
      // Don't trap a task forever on one stubborn question: keep all real
      // results and put only the missing item(s) into 未分类.
      batch.forEach(function (q) { if (!map[q.id]) map[q.id] = '未分类'; });
      return map;
    }
    throw lastErr || new Error('AI 归类失败');
  }
  async function callBatchWithRetry2(batch, known) { return callBatchWithRetry(batch, known); }

  /* ---------------- Task lifecycle ---------------- */
  function createTargets(bank, mode) {
    var qs = (bank.questions || []).filter(function (q) { return q && q.id && qById(q.id); });
    if (mode === 'missing') return qs.filter(function (q) { return !moduleOf(q); }).map(function (q) { return q.id; });
    return qs.map(function (q) { return q.id; });
  }
  function legacyKindOf(modeOrExisting, legacy) {
    if (typeof modeOrExisting === 'string') return modeOrExisting === 'all' ? 'all' : 'missing';
    if (legacy && legacy.kind === 'all') return 'all';
    return 'missing';
  }
  function startTask(bankId, modeOrExisting, legacy, granularity) {
    var bank = bankById(bankId);
    if (!bank) { B.toast('题库不存在或已被删除', 'bad'); return null; }
    var existing = Array.isArray(modeOrExisting) ? modeOrExisting : [];
    var cur = tasks[bankId];
    if (cur) {
      if (cur.phase === 'running' || cur.phase === 'pause-requested') { B.toast('AI 正在后台划分这个题库，可在右下角查看进度'); renderAll(); return cur; }
      if (cur.phase === 'paused' || cur.phase === 'error') { resumeTask(bankId); return cur; }
      if (cur.phase === 'preview') { openPreviewFor(bankId); return cur; }
    }
    if (!bank.questions || !bank.questions.length) { B.toast('题库里还没有题目', 'bad'); return null; }
    var mode = legacyKindOf(modeOrExisting, legacy);
    var targets = createTargets(bank, mode);
    if (!targets.length) {
      if (mode === 'missing') { B.toast('题库里的题目都已有知识点模块，无需补齐'); return null; }
      B.toast('题库里还没有可归类的题目', 'bad'); return null;
    }
    var prev = {};
    targets.forEach(function (id) { var q = bankById(bankId).questions.filter(function (x) { return x.id === id; })[0]; if (q) prev[id] = String(q.module || ''); });
    var now = nowMs();
    var granularityOpt = normalizeGranularity(granularity || getGranularity());
    var moduleCap = moduleCapFor((bank.questions || []).length, granularityOpt);
    (B.store.moduleUndo || (B.store.moduleUndo = {}))[bankId] = { at: now, prev: prev };
    var t = { bankId: bankId, bankName: bank.name || '导入题库', mode: mode, phase: 'running', total: targets.length, done: 0, remaining: targets.slice(), createdAt: now, updatedAt: now, existing: existing.slice(0, 30), known: [], taxonomyDone: false, preview: false, previewMap: null, prev: null, error: '', autoResume: false, granularity: granularityOpt, moduleCap: moduleCap };
    tasks[bankId] = t;
    saveTasks(); renderAll();
    B.toast('AI 正在后台划分知识点模块，可离开此页或去做题');
    runTask(bankId);
    return t;
  }
  function startPreview(bankId, granularity) {
    var bank = bankById(bankId);
    if (!bank) { B.toast('题库不存在或已被删除', 'bad'); return null; }
    var cur = tasks[bankId];
    if (cur) {
      if (cur.phase === 'running' || cur.phase === 'pause-requested') { B.toast('这个题库已有 AI 任务在后台运行'); renderAll(); return cur; }
      if (cur.phase === 'paused' || cur.phase === 'error') { B.toast('请先在任务条上继续或取消当前任务'); renderAll(); return cur; }
      if (cur.phase === 'preview') { openPreviewFor(bankId); return cur; }
    }
    var missing = createTargets(bank, 'missing').length;
    var mode = missing > 0 ? 'missing' : 'all';
    if (mode === 'all' && !window.confirm('这个题库的题目都已有知识点模块。\n\n要先用 AI 重新预览划分全部 ' + (bank.questions || []).length + ' 题的结果吗？预览不会立即修改题目。')) return null;
    var targets = createTargets(bank, mode);
    if (!targets.length) { B.toast('题库里还没有可归类的题目', 'bad'); return null; }
    var prev = {};
    targets.forEach(function (id) { var q = bank.questions.filter(function (x) { return x.id === id; })[0]; if (q) prev[id] = String(q.module || ''); });
    var now = nowMs();
    var granularityOpt = normalizeGranularity(granularity || getGranularity());
    var moduleCap = moduleCapFor((bank.questions || []).length, granularityOpt);
    var t = { bankId: bankId, bankName: bank.name || '导入题库', mode: mode, phase: 'running', total: targets.length, done: 0, remaining: targets.slice(), createdAt: now, updatedAt: now, existing: [], known: [], taxonomyDone: false, preview: true, previewMap: {}, prev: prev, error: '', autoResume: false, granularity: granularityOpt, moduleCap: moduleCap };
    tasks[bankId] = t; saveTasks(); renderAll();
    B.toast('AI 正在后台生成划分预览，完成后先给你确认');
    runTask(bankId);
    return t;
  }
  function pauseTask(bankId) {
    var t = tasks[bankId]; if (!t) return;
    if (t.phase === 'running') { t.phase = 'pause-requested'; t.autoResume = false; t.updatedAt = nowMs(); saveTasks(); renderAll(); B.toast('当前这一批完成后就会暂停'); }
  }
  function resumeTask(bankId) {
    var t = tasks[bankId]; if (!t) return;
    if (t.phase !== 'paused' && t.phase !== 'error') return;
    t.phase = 'running'; t.error = ''; t.autoResume = false; t.updatedAt = nowMs(); saveTasks(); renderAll();
    B.toast('继续 AI 划分');
    runTask(bankId);
  }
  function cancelTask(bankId) {
    var t = tasks[bankId]; if (!t) return;
    if (!activeRuns[bankId]) {
      delete tasks[bankId]; saveTasks(); renderAll(); closePreviewIfBank(bankId); B.toast('已取消 AI 划分任务');
      return;
    }
    t.phase = 'canceled'; t.autoResume = false; t.updatedAt = nowMs(); saveTasks(); renderAll();
    B.toast('正在取消，本批请求返回后会停止');
  }
  function applyPreview(bankId) {
    var t = tasks[bankId]; if (!t || t.phase !== 'preview') return;
    var bank = bankById(bankId); if (!bank) { delete tasks[bankId]; saveTasks(); renderAll(); return; }
    var now = nowMs();
    (B.store.moduleUndo || (B.store.moduleUndo = {}))[bankId] = { at: now, prev: t.prev || {} };
    (bank.questions || []).forEach(function (q) {
      if (t.previewMap && Object.prototype.hasOwnProperty.call(t.previewMap, q.id)) { q.module = t.previewMap[q.id] || ''; q.moduleUpdatedAt = now; }
    });
    bank.updatedAt = now;
    delete tasks[bankId]; saveTasks();
    B.registerImportedQuestions(); B.saveStore();
    B.closeModal();
    B.toast('已应用 AI 预览的模块划分，可随时撤销');
    B.openImportedBankPractice(bankId);
    renderAll();
  }
  function cancelPreview(bankId) {
    var t = tasks[bankId]; if (!t || t.phase !== 'preview') return;
    delete tasks[bankId]; saveTasks(); B.closeModal(); renderAll(); B.toast('已放弃这次 AI 预览，原模块未改动');
    if (bankById(bankId)) B.openImportedBankPractice(bankId);
  }

  async function runTask(bankId) {
    var t = tasks[bankId]; if (!t || t.phase !== 'running') return;
    if (activeRuns[bankId]) return;
    activeRuns[bankId] = true;
    var startedAt = nowMs();
    try {
      ensureConfigured();
      var bank0 = bankById(bankId);
      if (!bank0) throw new Error('题库不存在或已被删除');
      if (!t.taxonomyDone) {
        var known = knownModulesFromBank(bank0, Array.isArray(t.existing) ? t.existing : []);
        if ((t.known || []).length) known = t.known.slice();
        var regenerate = !known.length || t.mode === 'all' || !!t.preview;
        var granularityOpt = normalizeGranularity(t.granularity);
        var moduleCap = Number(t.moduleCap) || moduleCapFor((bank0.questions || []).length, granularityOpt);
        if (regenerate) known = [];
        if (regenerate && t.total > 4) {
          try {
            var tax = await askTaxonomy(bank0, granularityOpt, (bank0.questions || []).length);
            tax.forEach(function (n) { if (known.indexOf(n) < 0) known.push(n); });
          } catch (e) {}
        }
        t.known = (regenerate ? known.slice(0, moduleCap) : known.slice(0, 30));
        t.taxonomyDone = true; t.updatedAt = nowMs(); saveTasks(); renderAll();
        if (t.phase === 'pause-requested') {
          t.phase = 'paused'; t.updatedAt = nowMs(); saveTasks(); renderAll();
          B.toast('AI 划分已暂停，已保存当前进度');
          return;
        }
        if (t.phase !== 'running') return;
      }
      while (t.phase === 'running' && t.remaining.length) {
        var bank = bankById(bankId); if (!bank) throw new Error('题库不存在或已被删除');
        var rem = t.remaining.slice();
        var ids = rem.slice(0, BATCH);
        var qs = [];
        ids.forEach(function (id) { var q = qById(id); if (q) qs.push(q); });
        if (qs.length !== ids.length) {
          var alive = {}; qs.forEach(function (q) { alive[q.id] = 1; });
          var gone = ids.filter(function (id) { return !alive[id]; }).length;
          // A question can be edited or removed while a background task is running.
          // Drop ids that no longer exist, but never drop unprocessed questions in this batch.
          t.remaining = t.remaining.filter(function (id) { return !!qById(id); });
          t.total = Math.max(t.done, t.total - gone); t.updatedAt = nowMs(); saveTasks();
        }
        if (!qs.length) continue;
        var got = await callBatchWithRetry(qs, t.known || [], t);
        if (t.phase === 'canceled') return;
        if (t.phase !== 'running' && t.phase !== 'pause-requested') return;
        var bankNow = bankById(bankId); if (!bankNow) throw new Error('题库不存在或已被删除');
        var stamp = nowMs();
        var assigned = {};
        qs.forEach(function (q) {
          var name = cleanModuleName(got[q.id]) || '未分类';
          assigned[q.id] = 1;
          if (t.preview) { if (!t.previewMap) t.previewMap = {}; t.previewMap[q.id] = name; }
          else {
            var live = null; for (var i = 0; i < bankNow.questions.length; i++) if (bankNow.questions[i].id === q.id) { live = bankNow.questions[i]; break; }
            if (live) { live.module = name; live.moduleUpdatedAt = stamp; }
          }
          if (!t.known) t.known = [];
          if (t.known.indexOf(name) < 0 && t.known.length < (Number(t.moduleCap) || 30)) t.known.push(name);
        });
        t.done = Math.min(t.total, t.done + qs.length);
        t.remaining = t.remaining.filter(function (id) { return !assigned[id] && qById(id); });
        t.updatedAt = nowMs(); t.error = '';
        if (!t.preview) {
          bankNow.updatedAt = stamp;
          B.registerImportedQuestions();
          B.saveStore();
        }
        saveTasks();
        renderAll();
        if (t.phase === 'pause-requested') { t.phase = 'paused'; t.updatedAt = nowMs(); saveTasks(); renderAll(); B.toast('AI 划分已暂停，已保存当前进度'); return; }
      }
      if (t.phase === 'running' && !t.remaining.length) {
        t.updatedAt = nowMs();
        if (t.preview) {
          t.phase = 'preview'; saveTasks(); renderAll(); B.toast('AI 预览已生成，请确认是否应用到题库');
          openPreviewFor(bankId);
        } else {
          t.phase = 'done'; t.finishedAt = nowMs(); saveTasks();
          B.toast('AI 知识点模块划分完成，已自动保存并开始同步');
          B.refreshViewAfterSync();
          renderAll();
          // If the bank's practice setup modal is still open, refresh its module list.
          try {
            var mm = document.querySelector('[data-import-bank-id]');
            if (mm && mm.getAttribute('data-import-bank-id') === bankId) B.openImportedBankPractice(bankId);
          } catch (e) {}
          clearTimeout(doneTimers[bankId]);
          doneTimers[bankId] = setTimeout(function () {
            if (tasks[bankId] === t) { delete tasks[bankId]; saveTasks(); renderAll(); }
          }, 12000);
        }
      }
    } catch (err) {
      if (t.phase === 'canceled') return;
      if (t.phase === 'pause-requested') { t.phase = 'paused'; saveTasks(); B.toast('AI 划分已暂停'); renderAll(); return; }
      if (t.phase === 'running') {
        t.phase = 'error'; t.error = String(err && err.message || err); t.autoResume = false; t.updatedAt = nowMs(); saveTasks();
        B.toast('AI 划分失败：' + t.error, 'bad'); renderAll();
      }
    } finally {
      delete activeRuns[bankId];
      if (tasks[bankId] === t && t.phase === 'canceled') { delete tasks[bankId]; saveTasks(); renderAll(); }
      if (tasks[bankId] === t && t.phase === 'running') setTimeout(function () { runTask(bankId); }, 0);
    }
  }

  /* ---------------- Module management / preview UI ---------------- */
  function modalEl() { return document.querySelector('#modalRoot .modal') || document.querySelector('#modalRoot').firstElementChild; }
  function invalidateUndo(bankId) { if (B.store.moduleUndo && B.store.moduleUndo[bankId]) delete B.store.moduleUndo[bankId]; }
  function reopenManager(bankId) { setTimeout(function () { openModuleManager(bankId); }, 20); }
  function openModuleManager(bankId) {
    var bank = bankById(bankId); if (!bank) { B.toast('题库不存在或已被删除', 'bad'); return; }
    var counts = {}, total = 0, missing = 0;
    (bank.questions || []).forEach(function (q) { var m = moduleOf(q); total++; if (m) counts[m] = (counts[m] || 0) + 1; else missing++; });
    var mods = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
    var rows = mods.map(function (m) {
      return '<tr><td><label class="v118-check"><input type="checkbox" class="v118-mod-check" value="' + E(m) + '"><b>' + E(m) + '</b></label></td><td>' + counts[m] + '</td>' +
        '<td class="v118-row-actions"><button type="button" class="v118-mini-btn" data-v118-mod-act="rename" data-module="' + E(m) + '">重命名</button>' +
        '<button type="button" class="v118-mini-btn is-danger" data-v118-mod-act="delete" data-module="' + E(m) + '">删除</button></td></tr>';
    }).join('');
    var undo = B.store.moduleUndo && B.store.moduleUndo[bankId];
    var hasUndo = !!(undo && undo.prev && Object.keys(undo.prev).length);
    var undoText = hasUndo ? '可撤销上一次 AI 划分（' + Object.keys(undo.prev).length + ' 题，' + new Date(undo.at).toLocaleString() + '）' : '暂无可撤销的上一次 AI 划分';
    var html = '<div class="modal-head"><div><h2>整理知识点模块</h2><p>' + E(bank.name) + ' · 共 ' + total + ' 题</p></div>' +
      '<button type="button" class="modal-close" data-close aria-label="关闭"><svg><use href="#i-x"></use></svg></button></div>' +
      '<div class="modal-body v118-manager"><p class="v118-hint">勾选一个或多个模块，可以批量移动全部题目；也可以直接重命名、删除。模块操作会同步到所有设备。</p>' +
      (mods.length ? '<div class="v118-table-wrap"><table class="v118-table v118-manager-table"><thead><tr><th>知识点模块</th><th>题数</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<div class="v118-empty-box">这个题库还没有知识点模块。可先用 AI 自动划分，或使用下方按钮撤销上次 AI 划分。</div>') +
      (missing ? '<p class="v118-hint">另有 ' + missing + ' 题还没有知识点模块（未分类），可用 AI 补齐。</p>' : '') +
      '<div class="v118-bulk-row"><label>把所选模块的题目移到 / 合并到：</label><select id="v118BulkTarget" class="v118-input v118-select">' + (mods.length ? mods.map(function (m) { return '<option value="' + E(m) + '">' + E(m) + '（' + counts[m] + ' 题）</option>'; }).join('') : '<option value="">暂无模块</option>') + '</select>' +
        '<button type="button" class="btn btn-soft btn-sm" data-v118-mod-bulk="move" id="v118BulkMove"' + (mods.length ? '' : ' disabled') + '>移动所选</button>' +
        '<button type="button" class="btn btn-soft btn-sm" data-v118-mod-bulk="merge" id="v118BulkMerge"' + (mods.length ? '' : ' disabled') + '>合并所选</button></div>' +
      '<div class="v118-manager-foot"><button type="button" class="btn btn-soft btn-sm" id="v118UndoAi"' + (hasUndo ? '' : ' disabled') + '>撤销上一次 AI 划分</button><span class="v118-hint">' + E(undoText) + '</span></div></div>' +
      '<div class="modal-foot"><span class="modal-note">共 ' + mods.length + ' 个模块</span><button type="button" class="btn btn-soft" id="v118ManagerReturn">返回练习设置</button><button type="button" class="btn btn-primary" data-close>完成</button></div>';
    var modal = B.openModal(html, { wide: true });
    if (!modal) return;
    modal.addEventListener('click', function (e) {
      var t = e.target; if (!t || !t.closest) return;
      var btn = t.closest('[data-v118-mod-act]');
      if (btn) {
        e.preventDefault();
        var act = btn.getAttribute('data-v118-mod-act'), old = btn.getAttribute('data-module');
        if (act === 'rename') {
          V.askText({ title: '重命名模块', value: old, hint: '题库中使用这个模块的题目会一起改名。', placeholder: '新的模块名称' }).then(function (v) {
            if (v == null) { reopenManager(bankId); return; }
            var nn = cleanModuleName(v); if (!nn) { B.toast('模块名称不能为空', 'bad'); reopenManager(bankId); return; }
            if (nn === old) { reopenManager(bankId); return; }
            var b = bankById(bankId); if (!b) return;
            if (Object.keys(counts).indexOf(nn) >= 0 && !window.confirm('模块「' + nn + '」已存在。\n重命名会把两个模块合并，确定吗？')) { reopenManager(bankId); return; }
            var now = nowMs();
            (b.questions || []).forEach(function (q) { if (moduleOf(q) === old) { q.module = nn; q.moduleUpdatedAt = now; } });
            b.updatedAt = now; invalidateUndo(bankId); B.registerImportedQuestions(); B.saveStore(); B.refreshViewAfterSync(); renderAll(); reopenManager(bankId); B.toast('模块已重命名');
          });
        } else if (act === 'delete') {
          if (!window.confirm('确定删除模块「' + old + '」吗？\n这 ' + (counts[old] || 0) + ' 道题会变为未分类，题目本身不会删除。')) return;
          var b = bankById(bankId); if (!b) return;
          var now2 = nowMs();
          (b.questions || []).forEach(function (q) { if (moduleOf(q) === old) { q.module = ''; q.moduleUpdatedAt = now2; } });
          b.updatedAt = now2; invalidateUndo(bankId); B.registerImportedQuestions(); B.saveStore(); B.refreshViewAfterSync(); renderAll(); reopenManager(bankId); B.toast('已删除模块，相关题目已变为未分类');
        }
        return;
      }
      var bulk = t.closest('[data-v118-mod-bulk]');
      if (bulk) {
        var selected = $$('.v118-mod-check:checked', modal).map(function (i) { return i.value; });
        var target = ($('#v118BulkTarget', modal) || {}).value || '';
        if (!selected.length) { B.toast('请先勾选要处理的模块', 'bad'); return; }
        if (!target) { B.toast('目标模块不可用', 'bad'); return; }
        if (bulk.getAttribute('data-v118-mod-bulk') === 'merge' && selected.indexOf(target) < 0) { B.toast('“合并”时，目标模块也必须在勾选的模块里；只想移动请点“移动所选”', 'bad'); return; }
        var b3 = bankById(bankId); if (!b3) return;
        var now3 = nowMs();
        (b3.questions || []).forEach(function (q) { if (selected.indexOf(moduleOf(q)) >= 0) { q.module = target; q.moduleUpdatedAt = now3; } });
        b3.updatedAt = now3; invalidateUndo(bankId); B.registerImportedQuestions(); B.saveStore(); B.refreshViewAfterSync(); renderAll(); reopenManager(bankId); B.toast(selected.length > 1 ? '已合并所选模块' : '已移动所选模块的题目');
        return;
      }
      if (t.closest('#v118UndoAi')) {
        var u = B.store.moduleUndo && B.store.moduleUndo[bankId]; if (!u || !u.prev) return;
        if (!window.confirm('撤销上一次 AI 划分？\n会把涉及的题目恢复为划分前的模块。')) return;
        var b4 = bankById(bankId); if (!b4) return;
        var now4 = nowMs();
        (b4.questions || []).forEach(function (q) { if (Object.prototype.hasOwnProperty.call(u.prev, q.id)) { q.module = u.prev[q.id] || ''; q.moduleUpdatedAt = now4; } });
        b4.updatedAt = now4; delete B.store.moduleUndo[bankId]; B.registerImportedQuestions(); B.saveStore(); B.refreshViewAfterSync(); renderAll(); reopenManager(bankId); B.toast('已撤销上一次 AI 划分');
        return;
      }
      if (t.closest('#v118ManagerReturn')) { B.closeModal(); B.openImportedBankPractice(bankId); return; }
    });
  }

  function closePreviewIfBank(bankId) {
    var modal = modalEl();
    if (modal && modal.getAttribute('data-v118-preview-bank') === bankId) B.closeModal();
  }
  function openPreviewFor(bankId) {
    var t = tasks[bankId]; if (!t || t.phase !== 'preview') { if (t) openPreview(t); return; }
    openPreview(t);
  }
  function openPreview(t) {
    var bank = bankById(t.bankId); if (!bank) return;
    var map = t.previewMap || {};
    var cnt = {}, changed = 0, same = 0;
    Object.keys(map).forEach(function (id) { var n = map[id] || '未分类'; cnt[n] = (cnt[n] || 0) + 1; if ((t.prev && t.prev[id] || '') !== n) changed++; else same++; });
    var newCount = Object.keys(cnt).length;
    var chips = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; }).map(function (n) { return '<span class="v118-preview-chip">' + E(n) + ' <small>' + cnt[n] + '</small></span>'; }).join('');
    var samples = Object.keys(map).slice(0, 18).map(function (id) {
      var q = qById(id); if (!q) return '';
      var before = (t.prev && t.prev[id] || '').trim() || '未分类';
      var after = map[id] || '未分类';
      return '<div class="v118-preview-item"><div class="v118-preview-mod"><span class="v118-old">' + E(before) + '</span><span class="v118-arrow">→</span><span class="v118-new">' + E(after) + '</span></div><p>' + E(String(q.stem || '').replace(/\s+/g, ' ').slice(0, 90)) + '</p></div>';
    }).join('');
    var html = '<div class="modal-head"><div><h2>AI 划分预览</h2><p>' + E(bank.name) + ' · 共 ' + Object.keys(map).length + ' 题，将归入 ' + newCount + ' 个模块</p></div><button type="button" class="modal-close" data-v118-preview-cancel aria-label="关闭"><svg><use href="#i-x"></use></svg></button></div>' +
      '<div class="modal-body v118-preview"><p class="v118-hint">当前只是预览，还没有改动题库。确认后才会应用；应用后还可以在“整理知识点模块”里撤销这一次 AI 划分。</p>' +
      '<div class="v118-preview-stats"><span>有变化 <b>' + changed + '</b> 题</span><span>保持原模块 <b>' + same + '</b> 题</span></div>' +
      '<div class="v118-preview-chips">' + chips + '</div>' +
      '<h3 class="v118-subhead">题目预览（前 18 题）</h3><div class="v118-preview-list">' + samples + '</div></div>' +
      '<div class="modal-foot"><span class="modal-note">不应用的话，点“放弃此次划分”原模块保持不变</span><button type="button" class="btn btn-soft" id="v118PreviewCancel">放弃此次划分</button><button type="button" class="btn btn-primary" id="v118PreviewApply">确认应用</button></div>';
    var modal = B.openModal(html, { wide: true });
    if (!modal) return;
    modal.setAttribute('data-v118-preview-bank', t.bankId);
    var cancelX = modal.querySelector('[data-v118-preview-cancel]'); if (cancelX) cancelX.addEventListener('click', function () { B.closeModal(); });
    var cancel = modal.querySelector('#v118PreviewCancel'); if (cancel) cancel.addEventListener('click', function () { cancelPreview(t.bankId); });
    var apply = modal.querySelector('#v118PreviewApply'); if (apply) apply.addEventListener('click', function () { applyPreview(t.bankId); });
  }

  /* ---------------- Practice modal enhancement & dock ---------------- */
  function enhancePracticeModal() {
    var modal = document.querySelector('[data-import-bank-id]');
    if (!modal) return;
    var bankId = modal.getAttribute('data-import-bank-id');
    var area = modal.querySelector('#impPracticeModuleArea');
    if (!area) return;
    var origBtn = modal.querySelector('#impPracticeAiClassify'); if (origBtn) origBtn.style.display = 'none';
    var origStatus = modal.querySelector('#impPracticeAiStatus'); if (origStatus) origStatus.style.display = 'none';
    // The original job bar is replaced by the v1.18 task bar.
    var oldDock = document.getElementById('aiTaskDock'); if (oldDock) oldDock.hidden = true;
    var wrap = modal.querySelector('#v118PracticeTools');
    if (!wrap) {
      wrap = document.createElement('div'); wrap.id = 'v118PracticeTools'; wrap.className = 'v118-practice-tools';
      area.insertAdjacentElement('afterend', wrap);
    }
    var bank = bankById(bankId); if (!bank) return;
    var qs = bank.questions || [];
    var missing = qs.filter(function (q) { return !moduleOf(q); }).length;
    var modCount = {}; qs.forEach(function (q) { if (moduleOf(q)) modCount[moduleOf(q)] = 1; });
    var t = tasks[bankId];
    var gran = t && t.granularity ? normalizeGranularity(t.granularity) : getGranularity();
    var granInfo = GRANULARITIES[gran];
    var granLocked = !!(t && ['running', 'pause-requested', 'paused', 'error', 'preview'].indexOf(t.phase) >= 0);
    var taskHtml = '';
    if (t && ['running', 'pause-requested', 'paused', 'error', 'preview'].indexOf(t.phase) >= 0) {
      var pct = t.total ? Math.round(t.done / t.total * 100) : 0;
      var status = t.phase === 'running' ? 'AI 正在后台划分…' : t.phase === 'pause-requested' ? '正在暂停（等当前批完成）…' : t.phase === 'paused' ? '已暂停' : t.phase === 'error' ? '划分出错：' + (t.error || '未知错误') : 'AI 划分预览已生成，等待你确认';
      taskHtml = '<div class="v118-task-inline ' + (t.phase === 'error' ? 'is-bad' : '') + '"><div class="v118-task-line"><span>' + E(status) + '</span><b>' + t.done + ' / ' + t.total + '</b></div>' +
        '<div class="v118-progress"><i style="width:' + pct + '%"></i></div>' +
        '<div class="v118-row-btns">' +
        (t.phase === 'running' ? '<button type="button" class="v118-mini-btn" data-v118-task-act="pause" data-bank-id="' + E(bankId) + '">暂停</button>' : '') +
        ((t.phase === 'paused' || t.phase === 'error') ? '<button type="button" class="v118-mini-btn" data-v118-task-act="resume" data-bank-id="' + E(bankId) + '">继续划分</button>' : '') +
        (t.phase === 'preview' ? '<button type="button" class="v118-mini-btn" data-v118-task-act="preview" data-bank-id="' + E(bankId) + '">查看预览并确认</button>' : '') +
        ((t.phase === 'paused' || t.phase === 'error' || t.phase === 'preview') ? '<button type="button" class="v118-mini-btn is-danger" data-v118-task-act="cancel" data-bank-id="' + E(bankId) + '">取消</button>' : '') +
        (t.phase === 'pause-requested' ? '<span class="v118-hint">当前批次完成后会暂停，进度会保留</span>' : '') +
        '</div></div>';
    }
    var startLabel = missing > 0 ? 'AI 补齐未分类题目（' + missing + ' 题）' : 'AI 重新划分全部题目';
    var busy = t && ['running', 'pause-requested'].indexOf(t.phase) >= 0;
    var granOptions = ['fine', 'balanced', 'coarse'].map(function (g) {
      return '<option value="' + g + '"' + (g === gran ? ' selected' : '') + '>' + GRANULARITIES[g].label + '</option>';
    }).join('');
    var html = '<div class="v118-granularity-row"><label for="v118PracticeGranularity">划分精细度</label>' +
      '<select id="v118PracticeGranularity" class="v118-select v118-granularity-select" data-v118-granularity' + (granLocked ? ' disabled title="当前任务结束后可改用其他精细度"' : '') + '>' + granOptions + '</select>' +
      '<span class="v118-granularity-tip">' + E(granInfo.tip) + ' 当前任务最多约 ' + moduleCapFor(qs.length, gran) + ' 个模块。</span></div>' +
      '<div class="v118-tool-row">' +
      (busy ? '' : '<button type="button" class="btn btn-soft btn-sm" id="v118AiStartBtn"' + (qs.length ? '' : ' disabled') + '>' + E(startLabel) + '</button>') +
      '<button type="button" class="btn btn-soft btn-sm" id="v118AiPreviewBtn"' + (busy ? ' disabled' : '') + '>AI 预览后再应用</button>' +
      '<button type="button" class="btn btn-soft btn-sm" id="v118ManageModulesBtn">整理 / 重命名 / 撤销</button>' +
      '</div>' + taskHtml +
      '<p class="v118-hint v118-tools-note">AI 划分现在会在后台分批进行：可以关闭页面、返回首页或直接去做题，进度会自动保存；若关闭网页，重新打开后可继续未完成的任务。</p>';
    // This function is called by a MutationObserver. Writing innerHTML again with
    // identical content would trigger another mutation and loop forever.
    if (wrap.getAttribute('data-v118-html') === html) return;
    wrap.setAttribute('data-v118-html', html);
    wrap.innerHTML = html;
  }
  function renderDock() {
    var el = document.getElementById('v118AiDock');
    if (!el) {
      el = document.createElement('div'); el.id = 'v118AiDock'; el.className = 'v118-ai-dock'; el.hidden = true;
      document.body.appendChild(el);
      el.addEventListener('click', function (e) {
        var act = e.target && e.target.closest && e.target.closest('[data-v118-dock-act]');
        if (act) {
          e.stopPropagation();
          var b = act.getAttribute('data-bank-id'), a = act.getAttribute('data-v118-dock-act');
          if (a === 'pause') pauseTask(b); else if (a === 'resume') resumeTask(b); else if (a === 'cancel') { if (window.confirm('取消该题库的 AI 划分任务？\n已完成的批次会保留，剩余题目保持原样。')) cancelTask(b); } else if (a === 'preview') openPreviewFor(b);
          return;
        }
        var main = e.target && e.target.closest && e.target.closest('[data-v118-dock-open]');
        if (main) B.openImportedBankPractice(main.getAttribute('data-v118-dock-open'));
      });
    }
    var list = Object.keys(tasks).map(function (k) { return tasks[k]; }).filter(function (t) { return ['running', 'pause-requested', 'paused', 'error', 'preview'].indexOf(t.phase) >= 0; });
    if (!list.length) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = list.slice(0, 4).map(function (t) {
      var pct = t.total ? Math.round(t.done / t.total * 100) : 0;
      var title = t.phase === 'running' ? 'AI 正在后台划分知识点' : t.phase === 'pause-requested' ? '正在暂停…' : t.phase === 'paused' ? 'AI 划分已暂停' : t.phase === 'error' ? 'AI 划分失败，可重试' : 'AI 划分预览待确认';
      var hasBtns = t.phase !== 'pause-requested';
      return '<div class="v118-dock-task" data-v118-dock-open="' + E(t.bankId) + '" role="button" tabindex="0">' +
        '<div class="v118-dock-head"><span class="v118-dock-title">' + E(title) + '</span><b>' + t.done + ' / ' + t.total + ' 题' + (t.remaining && t.remaining.length ? ' · 剩余 ' + t.remaining.length : '') + '</b></div>' +
        '<div class="v118-dock-bank">' + E(t.bankName || '题库') + '</div>' +
        '<div class="v118-progress"><i style="width:' + pct + '%"></i></div>' +
        (t.phase === 'error' ? '<div class="v118-dock-error">' + E(t.error || '未知错误') + '</div>' : '') +
        (hasBtns ? '<div class="v118-dock-btns">' +
          (t.phase === 'running' ? '<button type="button" class="v118-dock-btn" data-v118-dock-act="pause" data-bank-id="' + E(t.bankId) + '">暂停</button>' : '') +
          ((t.phase === 'paused' || t.phase === 'error') ? '<button type="button" class="v118-dock-btn is-primary" data-v118-dock-act="resume" data-bank-id="' + E(t.bankId) + '">继续</button>' : '') +
          (t.phase === 'preview' ? '<button type="button" class="v118-dock-btn is-primary" data-v118-dock-act="preview" data-bank-id="' + E(t.bankId) + '">查看预览</button>' : '') +
          ((t.phase === 'paused' || t.phase === 'error' || t.phase === 'preview') ? '<button type="button" class="v118-dock-btn is-danger" data-v118-dock-act="cancel" data-bank-id="' + E(t.bankId) + '">取消</button>' : '') +
          '</div>' : '') +
      '</div>';
    }).join('');
  }
  function renderAll() {
    enhancePracticeModal();
    renderDock();
    if (V.renderHomeStudy) V.renderHomeStudy();
    if (V.renderSyncPanel) {}
  }

  /* ---------------- Starts / events ---------------- */
  function startFromModal() {
    var modal = document.querySelector('[data-import-bank-id]'); if (!modal) return;
    var bankId = modal.getAttribute('data-import-bank-id'), bank = bankById(bankId);
    if (!bank) return;
    var missing = (bank.questions || []).filter(function (q) { return !moduleOf(q); }).length;
    var granSel = modal.querySelector('[data-v118-granularity]');
    var gran = granSel ? granSel.value : getGranularity();
    if (missing === 0) {
      if (!window.confirm('这个题库的题目都有知识点模块了。\n\n要用 AI 重新划分全部 ' + (bank.questions || []).length + ' 题吗？')) return;
      startTask(bankId, 'all', undefined, gran);
    } else startTask(bankId, 'missing', undefined, gran);
  }
  window.__v118StartAITask = function (bankId, existing, legacy, granularity) {
    try {
      if (legacy && typeof legacy === 'object') { legacy.status = 'canceled'; legacy.error = '已由 v1.18 后台任务接管'; }
      return startTask(bankId, existing, legacy, granularity);
    } catch (e) { B.toast('启动 AI 划分失败：' + (e && e.message || e), 'bad'); return null; }
  };
  document.addEventListener('click', function (e) {
    var t = e.target; if (!t || !t.closest) return;
    var aiBtn = t.closest('#impPracticeAiClassify');
    if (aiBtn) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); startFromModal(); return; }
    if (t.closest('#v118AiStartBtn')) { startFromModal(); return; }
    if (t.closest('#v118AiPreviewBtn')) { var m = document.querySelector('[data-import-bank-id]'); if (m) { var gs = m.querySelector('[data-v118-granularity]'); startPreview(m.getAttribute('data-import-bank-id'), gs ? gs.value : getGranularity()); } return; }
    if (t.closest('#v118ManageModulesBtn')) { var m2 = document.querySelector('[data-import-bank-id]'); if (m2) openModuleManager(m2.getAttribute('data-import-bank-id')); return; }
    var act = t.closest('[data-v118-task-act]');
    if (act) {
      var b = act.getAttribute('data-bank-id'), a = act.getAttribute('data-v118-task-act');
      if (a === 'pause') pauseTask(b); else if (a === 'resume') resumeTask(b); else if (a === 'cancel') { if (window.confirm('取消该题库的 AI 划分任务？\n已完成的批次会保留，剩余题目保持原样。')) cancelTask(b); } else if (a === 'preview') openPreviewFor(b);
      return;
    }
  }, true);
  document.addEventListener('change', function (e) {
    var sel = e.target && e.target.closest && e.target.closest('[data-v118-granularity]');
    if (!sel) return;
    setGranularity(sel.value);
  }, true);

  var modalRoot = document.getElementById('modalRoot');
  if (modalRoot && window.MutationObserver) {
    var obs = new MutationObserver(function () { enhancePracticeModal(); });
    obs.observe(modalRoot, { childList: true, subtree: true, characterData: true });
  }

  function initAI() {
    restoreTasks();
    var oldDock = document.getElementById('aiTaskDock'); if (oldDock) oldDock.hidden = true;
    enhancePracticeModal();
    renderDock();
    // Automatically continue jobs that were running when the page was closed.
    setTimeout(function () {
      Object.keys(tasks).forEach(function (id) {
        var t = tasks[id];
        if (t.autoResume && t.phase === 'paused') { t.autoResume = false; t.phase = 'running'; saveTasks(); renderAll(); runTask(id); }
      });
    }, 1600);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(initAI, 0); });
  else setTimeout(initAI, 0);

  V.ai = Object.assign(V.ai || {}, {
    getTasks: getTasks, startTask: startTask, startPreview: startPreview, pauseTask: pauseTask, resumeTask: resumeTask, cancelTask: cancelTask,
    getGranularity: getGranularity, setGranularity: setGranularity, moduleCapFor: moduleCapFor, normalizeGranularity: normalizeGranularity,
    applyPreview: applyPreview, cancelPreview: cancelPreview, openPreviewFor: openPreviewFor, openModuleManager: openModuleManager,
    parseJsonLoose: parseJsonLoose, cleanModuleName: cleanModuleName, coerceAssignments: coerceAssignments, coerceModuleList: coerceModuleList,
    setRetryBase: function (ms) { retryBase = ms; }, renderAll: renderAll, saveTasks: saveTasks,
    _debug: { runTask: runTask, askBatch: askBatch, restoreTasks: restoreTasks }
  });
})();
