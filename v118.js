/* v1.18 core enhancements: PWA, spaced review, study report, result summary, bank rename, sync transparency. */
(function () {
  'use strict';
  var B = window.__railV118Bridge;
  if (!B) return;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var E = B.esc;
  var META_KEY = 'rail_v118_sync_meta_v1';
  var SNAP_KEY = 'rail_v118_snapshots_v1';
  var BACKUP_KEY = 'rail_v118_last_backup_snapshot';
  var installPrompt = null;
  var homeSig = '';
  var resultSig = '';
  var resultState = { busy: false, text: '', error: '', token: 0 };
  var lastMeta = null;

  function pad(n) { return String(n).padStart(2, '0'); }
  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function redact(s) {
    return String(s == null ? '' : s)
      .replace(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+/g, '***')
      .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '***')
      .replace(/\btvly-[A-Za-z0-9_-]+/gi, '***')
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***');
  }
  function readMeta() {
    if (lastMeta) return lastMeta;
    try { lastMeta = JSON.parse(localStorage.getItem(META_KEY) || '{}') || {}; } catch (e) { lastMeta = {}; }
    return lastMeta;
  }
  function writeMeta(patch) {
    var m = Object.assign({}, readMeta(), patch);
    lastMeta = m;
    try { localStorage.setItem(META_KEY, JSON.stringify(m)); } catch (e) {}
    try { localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: Date.now(), meta: m })); } catch (e) {}
  }
  function moduleName(q) { return String(q && q.module || '').trim() || '未分类'; }
  function allQs() { return Array.from(B.Q_BY_ID.values()); }
  function isStandalone() {
    try { return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true; } catch (e) { return false; }
  }

  /* ---------------- 学习统计 / 今日复习 ---------------- */
  function computeStudy() {
    var qs = allQs();
    var now = Date.now();
    var ans = B.store.answered || {}, wrong = B.store.wrong || {}, rs = B.store.reviewSchedule || {};
    var map = {};
    qs.forEach(function (q) {
      var name = moduleName(q);
      var m = map[name] || (map[name] = { name: name, total: 0, answered: 0, correct: 0, wrong: 0, due: 0 });
      m.total++;
      var a = ans[q.id];
      if (a) { m.answered++; if (a.ok) m.correct++; }
      if (wrong[q.id]) m.wrong++;
      if (rs[q.id] && Number(rs[q.id].due) <= now) m.due++;
    });
    var mods = Object.keys(map).map(function (k) {
      var m = map[k];
      m.acc = m.answered ? Math.round(m.correct / m.answered * 100) : null;
      m.score = m.wrong * 100 + (m.answered ? (100 - m.acc) : 45) + m.due * 12 + Math.min(m.total, 100) * 0.05;
      m.weak = m.total > 0 && (m.wrong > 0 || (m.answered > 0 && m.acc < 85) || m.answered === 0);
      return m;
    }).sort(function (a, b) { return b.score - a.score || a.name.localeCompare(b.name, 'zh'); });
    var overall = { total: qs.length, answered: Object.keys(ans).length, correct: 0, wrong: Object.keys(wrong).length, due: 0 };
    qs.forEach(function (q) { if (ans[q.id] && ans[q.id].ok) overall.correct++; if (rs[q.id] && Number(rs[q.id].due) <= now) overall.due++; });
    overall.acc = overall.answered ? Math.round(overall.correct / overall.answered * 100) : null;
    var used = {};
    var today = [];
    function push(id) { if (!id || used[id] || !B.Q_BY_ID.has(id) || today.length >= 20) return; used[id] = 1; today.push(id); }
    qs.filter(function (q) { return rs[q.id] && Number(rs[q.id].due) <= now; })
      .sort(function (a, b) { return Number(rs[a.id].due) - Number(rs[b.id].due); })
      .forEach(function (q) { push(q.id); });
    Object.keys(wrong).filter(function (id) { return B.Q_BY_ID.has(id); })
      .sort(function (a, b) { return Number((wrong[a] || {}).ts || 0) - Number((wrong[b] || {}).ts || 0); })
      .forEach(function (id) { push(id); });
    mods.filter(function (m) { return m.weak; }).forEach(function (m) {
      if (today.length >= 20) return;
      var list = qs.filter(function (q) { return moduleName(q) === m.name && !used[q.id]; });
      list.sort(function (a, b) {
        var wa = wrong[a.id] ? 1 : 0, wb = wrong[b.id] ? 1 : 0;
        if (wa !== wb) return wb - wa;
        var aa = ans[a.id] ? 1 : 0, ab = ans[b.id] ? 1 : 0;
        if (aa !== ab) return aa - ab;
        return a.n - b.n;
      });
      list.forEach(function (q) { push(q.id); });
    });
    var weak = mods.filter(function (m) { return m.weak; });
    return { qs: qs, mods: mods, overall: overall, today: today, weak: weak, rs: rs, now: now };
  }

  function syncStatusText() {
    var info = B.getSyncInfo ? B.getSyncInfo() : {};
    var m = readMeta();
    if (!info.configured) return { cls: '', text: '云端同步未开启：在“云端同步”里填入 Gist 后可自动多端同步', short: '同步未开启' };
    if (info.busy) return { cls: 'is-busy', text: '正在同步…', short: '同步中…' };
    if (m.lastError || info.lastError) {
      return { cls: 'is-bad', text: '上次同步失败：' + redact(m.lastError || info.lastError) + '（会继续自动重试）', short: '同步失败' };
    }
    var last = m.lastSuccessAt || info.lastAt || 0;
    var label = m.outcome || '已连接云端同步';
    if (last) return { cls: 'is-ok', text: '上次同步成功：' + fmtTime(last) + ' · ' + label, short: '同步正常' };
    return { cls: '', text: '已连接云端同步，等待首次自动同步', short: '等待同步' };
  }

  function todayButtonLabel(study) {
    if (!study.today.length) return '今日暂无建议复习';
    if (study.overall.due > 0) return '开始今日复习（' + study.today.length + ' 题 · 含到期 ' + Math.min(study.overall.due, 20) + ' 题）';
    return '开始今日复习（' + study.today.length + ' 题）';
  }

  function homeHtml(study) {
    var o = study.overall;
    var sync = syncStatusText();
    var weak = study.weak.slice(0, 6);
    return '<div class="v118-card-head"><div><div class="v118-eyebrow">SMART REVIEW</div><h2>智能复习计划</h2>' +
        '<p class="v118-sub">按遗忘规律安排到期错题，优先补薄弱知识点。今天建议先做 <b>' + study.today.length + '</b> 题。</p></div>' +
        '<div class="v118-head-actions">' +
          '<button type="button" class="btn btn-primary v118-main-btn" id="v118TodayReviewBtn"' + (study.today.length ? '' : ' disabled') + '>' + E(todayButtonLabel(study)) + '</button>' +
          '<button type="button" class="btn btn-soft" id="v118WeakBtn"' + (weak.length ? '' : ' disabled') + '>薄弱专项练习</button>' +
          '<button type="button" class="btn btn-soft" id="v118ReviewBtn">复习报告</button>' +
          (isStandalone() ? '' : '<button type="button" class="btn btn-ghost v118-install-btn" id="v118InstallBtn">安装到桌面</button>') +
        '</div></div>' +
      '<div class="v118-metrics">' +
        '<div class="v118-metric"><span>已学 / 总题数</span><strong>' + o.answered + ' <small>/ ' + o.total + '</small></strong></div>' +
        '<div class="v118-metric"><span>累计正确率</span><strong>' + (o.acc == null ? '—' : o.acc + '%') + '</strong></div>' +
        '<div class="v118-metric"><span>当前错题</span><strong class="' + (o.wrong ? 'is-bad' : 'is-ok') + '">' + o.wrong + '</strong></div>' +
        '<div class="v118-metric"><span>今日到期复习</span><strong class="' + (o.due ? 'is-warn' : '') + '">' + o.due + '</strong></div>' +
      '</div>' +
      '<div class="v118-sync-line ' + sync.cls + '"><span class="v118-sync-dot"></span><span class="v118-sync-text">' + E(sync.text) + '</span>' +
        '<button type="button" class="v118-link" id="v118SyncOpen">同步与历史</button></div>' +
      (weak.length ? '<div class="v118-weak-row"><span class="v118-weak-label">薄弱知识点</span>' + weak.map(function (m) {
        return '<button type="button" class="v118-weak-chip" data-v118-module-practice="' + E(m.name) + '" title="练习这个知识点"><b>' + E(m.name) + '</b><small>' + (m.acc == null ? '未练' : m.acc + '%') + ' · 错 ' + m.wrong + '</small></button>';
      }).join('') + '</div>' : '');
  }

  function renderHomeStudy() {
    var view = $('#view-home');
    if (!view) return;
    var study = computeStudy();
    var old = $('#v118HomeStudy');
    var sig = JSON.stringify([study.overall, study.today.length, study.weak.slice(0, 8).map(function (m) { return [m.name, m.total, m.answered, m.acc, m.wrong, m.due]; }), readMeta(), isStandalone(), B.getSyncInfo ? B.getSyncInfo().busy : 0]);
    if (old && sig === homeSig) return;
    if (!old) {
      old = document.createElement('section');
      old.id = 'v118HomeStudy';
      old.className = 'v118-home-study';
      var hero = view.querySelector('.hero');
      if (hero && hero.parentNode === view) hero.insertAdjacentElement('afterend', old);
      else view.insertBefore(old, view.firstChild);
    }
    homeSig = sig;
    old.innerHTML = homeHtml(study);
  }

  function startReview(ids, title) {
    ids = (ids || []).filter(function (id) { return B.Q_BY_ID.has(id); });
    if (!ids.length) { B.toast('暂时没有可练习的题目'); return; }
    try {
      if (window.RailAI && window.RailAI.detach) window.RailAI.detach();
      else if (window.RailAI && window.RailAI.close) window.RailAI.close();
    } catch (e) {}
    B.startSession({ mode: 'bank', ids: ids, title: title || '今日复习' });
  }
  function modulePractice(name) {
    var s = computeStudy();
    var list = s.qs.filter(function (q) { return moduleName(q) === name; });
    if (!list.length) { B.toast('这个知识点暂时没有题目'); return; }
    list.sort(function (a, b) {
      var wa = B.store.wrong[a.id] ? 1 : 0, wb = B.store.wrong[b.id] ? 1 : 0;
      if (wa !== wb) return wb - wa;
      var ra = s.rs[a.id] ? 1 : 0, rb = s.rs[b.id] ? 1 : 0;
      if (ra !== rb) return rb - ra;
      return a.n - b.n;
    });
    startReview(list.slice(0, 30).map(function (q) { return q.id; }), '薄弱专项 · ' + name);
  }

  function openReviewReport() {
    var s = computeStudy();
    var rows = s.mods.map(function (m) {
      return '<tr><td><b>' + E(m.name) + '</b></td><td>' + m.answered + ' / ' + m.total + '</td><td>' + (m.acc == null ? '—' : m.acc + '%') + '</td><td>' + m.wrong + '</td><td>' + m.due + '</td>' +
        '<td><button type="button" class="btn btn-soft btn-sm" data-v118-module-practice="' + E(m.name) + '">练一练</button></td></tr>';
    }).join('');
    B.openModal('<div class="modal-head"><div><h2>复习报告</h2><p>按知识点模块统计正确率、错题和到期复习</p></div>' +
      '<button type="button" class="modal-close" data-close aria-label="关闭"><svg><use href="#i-x"></use></svg></button></div>' +
      '<div class="modal-body v118-report"><div class="v118-report-hero"><div><span>累计已练</span><b>' + s.overall.answered + '</b></div><div><span>正确率</span><b>' + (s.overall.acc == null ? '—' : s.overall.acc + '%') + '</b></div><div><span>错题</span><b>' + s.overall.wrong + '</b></div><div><span>今日到期</span><b>' + s.overall.due + '</b></div></div>' +
      '<p class="v118-hint">记忆节奏：答对后按 1、3、7、15、30 天安排下次复习；答错会立即回到今日复习队列。</p>' +
      '<div class="v118-table-wrap"><table class="v118-table"><thead><tr><th>知识点模块</th><th>已练 / 题数</th><th>正确率</th><th>错题</th><th>到期</th><th></th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="6">还没有可统计的题目</td></tr>') + '</tbody></table></div></div>' +
      '<div class="modal-foot"><span class="modal-note">数据来自本机学习记录，也会随云端同步</span><button type="button" class="btn btn-primary" data-close>完成</button></div>', { wide: true });
  }

  /* ---------------- 结果页：可选的 AI 大数据总结 ---------------- */
  function resultKey(r) {
    var p = B.state.practice || {};
    return 'ai-summary:' + (p.historyId || (r && r.title || 'result') + ':' + (r && r.startTs || ''));
  }
  function renderResultSummary() {
    if (B.state.view !== 'result') return;
    var panel = $('#resultAiPanel');
    var r = B.state.result;
    if (!panel || !r) return;
    var sig = [r.title, r.mode, r.total, r.correct, r.elapsed, (r.ids || []).length, (r.ids || []).join(',')].join('|');
    if (sig !== resultSig) {
      resultSig = sig; resultState.busy = false; resultState.text = ''; resultState.error = ''; resultState.token++;
      panel.dataset.v118Built = '';
    }
    if (panel.dataset.v118Built === '1') return;
    panel.dataset.v118Built = '1';
    panel.classList.remove('hidden');
    panel.classList.add('v118-result-ai');
    if (resultState.busy) {
      panel.innerHTML = '<div class="v118-result-ai-head"><div><span class="v118-eyebrow">AI STUDY REPORT</span><h3>正在生成本次 AI 大数据总结…</h3></div></div><div class="v118-loading"><span></span><span></span><span></span><p>结合本次答题情况分析薄弱模块和复习重点，请稍候。</p></div>';
      return;
    }
    if (resultState.text) {
      panel.innerHTML = '<div class="v118-result-ai-head"><div><span class="v118-eyebrow">AI STUDY REPORT</span><h3>本次 AI 大数据总结</h3></div><button type="button" class="btn btn-soft btn-sm" id="v118ResultAiBtn">重新生成</button></div><div class="v118-result-ai-text">' + E(resultState.text) + '</div><div class="v118-hint">AI 总结已保存到学习记录并参与多端同步。</div>';
      return;
    }
    if (resultState.error) {
      panel.innerHTML = '<div class="v118-result-ai-head"><div><span class="v118-eyebrow">AI STUDY REPORT</span><h3>AI 大数据总结</h3></div><button type="button" class="btn btn-soft btn-sm" id="v118ResultAiBtn">重试</button></div><div class="v118-error-box">生成失败：' + E(resultState.error) + '</div>';
      return;
    }
    panel.innerHTML = '<div class="v118-result-ai-head"><div><span class="v118-eyebrow">AI STUDY REPORT</span><h3>要不要来一份 AI 大数据总结？</h3><p class="v118-sub">可选：分析本次正确率、各知识点表现和典型错题，给出接下来几天的复习建议。</p></div><button type="button" class="btn btn-primary" id="v118ResultAiBtn">生成 AI 总结</button></div>';
  }

  function generateResultSummary() {
    if (resultState.busy) return;
    var r = B.state.result;
    if (!r) return;
    var R = window.RailAI;
    if (!R || typeof R.complete !== 'function') { B.toast('AI 接口尚未就绪', 'bad'); return; }
    if (typeof R.isConfigured === 'function' && !R.isConfigured()) { B.toast('还没有配置 AI 接口。请先打开 AI 面板 → 设置，填写 API Key 并保存。', 'bad'); return; }
    var ids = r.ids || [];
    var wrongIds = (r.wrongIds || []).filter(function (id) { return B.Q_BY_ID.has(id); });
    var by = {};
    ids.forEach(function (id) {
      var q = B.Q_BY_ID.get(id); if (!q) return;
      var m = moduleName(q);
      var x = by[m] || (by[m] = { total: 0, wrong: 0 });
      x.total++;
      if (wrongIds.indexOf(id) >= 0) x.wrong++;
      else if (r.answers && r.answers[id] === '不知道') x.wrong++;
    });
    var lines = [];
    lines.push('【本次练习概况】标题：' + (r.title || '练习') + '；总题数：' + r.total + '；答对：' + r.correct + '；答错：' + r.wrong + '；未答：' + r.unanswered + '；用时（秒）：' + Math.round((r.elapsed || 0) / 1000) + '。');
    lines.push('【各模块表现】');
    Object.keys(by).forEach(function (name) { var x = by[name]; lines.push('- ' + name + '：共 ' + x.total + ' 题，错 ' + x.wrong + ' 题，正确率 ' + (x.total ? Math.round((x.total - x.wrong) / x.total * 100) : 0) + '%。'); });
    lines.push('【典型错题（最多 40 题）】');
    wrongIds.slice(0, 40).forEach(function (id, i) {
      var q = B.Q_BY_ID.get(id);
      var given = r.answers ? r.answers[id] : '';
      lines.push((i + 1) + '. [' + moduleName(q) + '] ' + String(q.stem || '').replace(/\s+/g, ' ').slice(0, 130) + ' ｜ 正确答案：' + B.answerLabel(q) + ' ｜ 我的作答：' + (given === '__unknown__' || given === '不知道' ? '不会' : (given || '未作答')) + (q.explanation ? ' ｜ 题库解析：' + String(q.explanation).replace(/\s+/g, ' ').slice(0, 120) : ''));
    });
    var system = '你是一位专业的铁路货运考试学习教练。请根据本次练习数据写一份简洁、具体、可执行的中文学习总结。不要编造数据，不要复述题目全文。按以下小标题输出：\n一、整体表现（2~3句）\n二、薄弱知识点（按模块列出正确率和问题）\n三、典型错题点评（选最有代表性的 3~6 题，指出错因和记忆要点；如果错题为0就说明本次没有错题并给巩固建议）\n四、下一步复习计划（可按1天/3天/7天给安排）\n控制在 500~900 字，语气像老师，不要空话套话，不要 Markdown 表格。';
    var messages = [{ role: 'system', content: system }, { role: 'user', content: lines.join('\n') }];
    resultState.busy = true; resultState.error = ''; resultState.text = '';
    var token = ++resultState.token;
    var panel = $('#resultAiPanel'); if (panel) { panel.dataset.v118Built = ''; }
    renderResultSummary();
    R.complete(messages, { maxTokens: 1800, temperature: 0.3, timeoutMs: 120000 }).then(function (text) {
      if (token !== resultState.token) return;
      resultState.busy = false; resultState.text = String(text || '').trim();
      var s = B.store.sessionSummaries || (B.store.sessionSummaries = {});
      s[resultKey(r)] = { text: resultState.text, at: Date.now(), title: r.title || '', mode: r.mode || '', total: r.total || 0, correct: r.correct || 0, wrong: r.wrong || 0 };
      B.saveStore();
      if (panel) panel.dataset.v118Built = '';
      renderResultSummary();
    }).catch(function (err) {
      if (token !== resultState.token) return;
      resultState.busy = false; resultState.error = redact(err && err.message ? err.message : err);
      if (panel) panel.dataset.v118Built = '';
      renderResultSummary();
    });
  }

  /* ---------------- 已添加题库改名 ---------------- */
  var importDrag = null;
  var IMPORT_DRAG_SELECTOR = '.imported-level-card[data-import-id], .import-card[data-import-id]';

  function importDragSiblings(parent, card) {
    return $$(IMPORT_DRAG_SELECTOR, parent).filter(function (c) { return c !== card; });
  }
  function finishImportDrag(success) {
    var d = importDrag;
    if (!d) return;
    importDrag = null;
    try { if (d.handle.releasePointerCapture) d.handle.releasePointerCapture(d.pointerId); } catch (e) {}
    document.removeEventListener('pointermove', onImportDragMove, true);
    document.removeEventListener('pointerup', onImportDragUp, true);
    document.removeEventListener('pointercancel', onImportDragCancel, true);
    if (!d.active) return;
    document.body.classList.remove('v118-drag-active');
    d.card.classList.remove('v118-dragging');
    // A drop must not also count as a click on the bank card (which would open practice).
    suppressImportClickUntil = Date.now() + 450;
    if (success) {
      if (d.placeholder && d.placeholder.parentNode === d.parent) d.parent.insertBefore(d.card, d.placeholder);
      if (d.placeholder && d.placeholder.parentNode) d.placeholder.parentNode.removeChild(d.placeholder);
      if (d.oldStyle == null) d.card.removeAttribute('style'); else d.card.setAttribute('style', d.oldStyle);
      commitImportDragOrder(d);
    } else {
      if (d.placeholder && d.placeholder.parentNode) d.parent.insertBefore(d.card, d.placeholder);
      if (d.placeholder && d.placeholder.parentNode) d.placeholder.parentNode.removeChild(d.placeholder);
      if (d.oldStyle == null) d.card.removeAttribute('style'); else d.card.setAttribute('style', d.oldStyle);
      if (d.originalAnchor && d.originalAnchor.parentNode === d.parent) d.parent.insertBefore(d.card, d.originalAnchor);
    }
  }
  var suppressImportClickUntil = 0;
  document.addEventListener('click', function (e) {
    if (Date.now() >= suppressImportClickUntil) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }, true);
  function commitImportDragOrder(d) {
    var parent = d.parent;
    var ids = $$(IMPORT_DRAG_SELECTOR, parent).map(function (c) { return c.getAttribute('data-import-id'); }).filter(Boolean);
    if (!ids.length) return;
    var byId = {};
    (B.store.imports || []).forEach(function (b) { if (b && b.id) byId[b.id] = b; });
    var before = (B.store.imports || []).map(function (b) { return b.id; });
    ids.forEach(function (id) { if (before.indexOf(id) < 0) before.push(id); });
    if (before.join('|') === ids.join('|')) return;
    var next = [];
    ids.forEach(function (id) { if (byId[id]) next.push(byId[id]); });
    (B.store.imports || []).forEach(function (b) { if (b && ids.indexOf(b.id) < 0) next.push(b); });
    B.store.imports = next;
    B.store.importOrder = { ids: next.map(function (b) { return b.id; }), updatedAt: Date.now() };
    B.saveStore();
    if (B.refreshViewAfterSync) B.refreshViewAfterSync();
    else if (V.refresh) V.refresh();
  }
  function onImportDragDown(e) {
    if (importDrag) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    var handle = e.target && e.target.closest ? e.target.closest('.v118-drag-handle') : null;
    if (!handle) return;
    var card = handle.closest(IMPORT_DRAG_SELECTOR);
    if (!card || !card.parentNode) return;
    var rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    importDrag = {
      pointerId: e.pointerId, handle: handle, card: card, parent: card.parentNode, startX: e.clientX, startY: e.clientY,
      rect: rect, active: false, oldStyle: card.getAttribute('style'), placeholder: null,
      originalAnchor: card.nextSibling
    };
    try { if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId); } catch (err) {}
    document.addEventListener('pointermove', onImportDragMove, { capture: true, passive: false });
    document.addEventListener('pointerup', onImportDragUp, true);
    document.addEventListener('pointercancel', onImportDragCancel, true);
  }
  function onImportDragMove(e) {
    var d = importDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    var dx = e.clientX - d.startX, dy = e.clientY - d.startY;
    if (!d.active) {
      if (Math.sqrt(dx * dx + dy * dy) < 6) return;
      d.active = true;
      var r = d.rect;
      var ph = document.createElement('div');
      ph.className = 'v118-drag-placeholder';
      ph.style.width = r.width + 'px';
      ph.style.height = r.height + 'px';
      ph.style.borderRadius = window.getComputedStyle(d.card).borderRadius;
      d.placeholder = ph;
      d.parent.insertBefore(ph, d.card);
      document.body.classList.add('v118-drag-active');
      d.card.classList.add('v118-dragging');
      d.card.style.width = r.width + 'px';
      d.card.style.height = r.height + 'px';
      d.card.style.left = r.left + 'px';
      d.card.style.top = r.top + 'px';
    }
    e.preventDefault();
    var r0 = d.rect;
    d.card.style.left = (r0.left + dx) + 'px';
    d.card.style.top = (r0.top + dy) + 'px';
    // Move the placeholder only when the pointer enters a sibling card.
    // Inserting on the side we came from makes dragging forwards and backwards
    // symmetric in one-row, two-column and wrapped mobile grids alike.
    var sibs = importDragSiblings(d.parent, d.card);
    var target = null;
    for (var i = 0; i < sibs.length; i++) {
      var r1 = sibs[i].getBoundingClientRect();
      if (e.clientX >= r1.left && e.clientX <= r1.right && e.clientY >= r1.top && e.clientY <= r1.bottom) {
        target = sibs[i];
        break;
      }
    }
    if (target) {
      var phIndex = Array.prototype.indexOf.call(d.parent.children, d.placeholder);
      var targetIndex = Array.prototype.indexOf.call(d.parent.children, target);
      if (targetIndex < phIndex) d.parent.insertBefore(d.placeholder, target);
      else d.parent.insertBefore(d.placeholder, target.nextSibling);
    }
  }
  function onImportDragUp(e) {
    var d = importDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    finishImportDrag(true);
  }
  function onImportDragCancel(e) {
    var d = importDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    finishImportDrag(false);
  }
  document.addEventListener('pointerdown', onImportDragDown, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var el = e.target && e.target.closest ? e.target.closest('[data-v118-rename-bank-title]') : null;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    renameBank(el.getAttribute('data-v118-rename-bank-title'), true);
  }, true);

  function enhanceBankCards() {
    $$('.import-card[data-import-id]').forEach(function (card) {
      var actions = card.querySelector('.bank-actions');
      if (!actions || actions.querySelector('[data-v118-rename-bank]')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-soft v118-rename-bank';
      btn.setAttribute('data-v118-rename-bank', '1');
      btn.innerHTML = '<svg><use href="#i-edit"></use></svg>改名';
      var del = actions.querySelector('[data-import-act="delete"]');
      if (del) actions.insertBefore(btn, del); else actions.appendChild(btn);
    });
  }
  function findBank(id) {
    return (B.store.imports || []).filter(function (b) { return b.id === id; })[0] || null;
  }
  function askText(opts) {
    return new Promise(function (resolve) {
      var title = opts && opts.title || '请输入', value = opts && opts.value || '', hint = opts && opts.hint || '', placeholder = opts && opts.placeholder || '';
      B.openModal('<div class="modal-head"><div><h2>' + E(title) + '</h2>' + (hint ? '<p>' + E(hint) + '</p>' : '') + '</div><button type="button" class="modal-close" data-v118-prompt-cancel aria-label="取消"><svg><use href="#i-x"></use></svg></button></div>' +
        '<div class="modal-body v118-prompt"><input type="text" id="v118PromptInput" class="v118-input" maxlength="80" value="' + E(value) + '" placeholder="' + E(placeholder) + '" autocomplete="off">' +
        '<div class="modal-foot"><button type="button" class="btn btn-soft" data-v118-prompt-cancel>取消</button><button type="button" class="btn btn-primary" id="v118PromptOk">确定</button></div></div>');
      var done = false;
      var input = $('#v118PromptInput');
      function finish(v) { if (done) return; done = true; B.closeModal(); resolve(v); }
      $$('[data-v118-prompt-cancel]').forEach(function (b) { b.addEventListener('click', function () { finish(null); }); });
      $('#v118PromptOk').addEventListener('click', function () { finish(input.value); });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); finish(input.value); } });
      setTimeout(function () { try { input.focus(); input.select(); } catch (e) {} }, 30);
    });
  }
  function renameBank(bankId, reopenPractice) {
    var bank = findBank(bankId);
    if (!bank) { B.toast('题库不存在或已被删除', 'bad'); return; }
    askText({ title: '重命名题库', value: bank.name, hint: '新名称会同步到所有设备，不会改变题目内容。', placeholder: '输入新的题库名称' }).then(function (v) {
      if (v != null) {
        var fresh = findBank(bankId);
        if (!fresh) { B.toast('题库不存在或已被删除', 'bad'); return; }
        var name = String(v).trim().replace(/\s+/g, ' ').slice(0, 60);
        if (!name) { B.toast('题库名称不能为空', 'bad'); return; }
        if (name === fresh.name) return;
        var now = Date.now();
        fresh.name = name;
        fresh.updatedAt = now;
        (fresh.questions || []).forEach(function (q) { q.importName = name; q.categoryLabel = name; });
        B.registerImportedQuestions();
        B.saveStore();
        if (B.refreshViewAfterSync) B.refreshViewAfterSync();
        setTimeout(enhanceBankCards, 0);
        B.toast('题库已改名为「' + name + '」');
      }
    }).then(function () {
      if (reopenPractice && B.openImportedBankPractice && findBank(bankId)) B.openImportedBankPractice(bankId);
    });
  }

  /* ---------------- 安装 PWA ---------------- */
  function showInstallGuide() {
    B.openModal('<div class="modal-head"><div><h2>安装到桌面</h2><p>安装后像 App 一样从桌面打开，弱网或断网也能继续刷题</p></div><button type="button" class="modal-close" data-close aria-label="关闭"><svg><use href="#i-x"></use></svg></button></div>' +
      '<div class="modal-body v118-install-guide">' +
      '<div><b>安卓 / 电脑 Chrome、Edge</b><p>地址栏右侧或浏览器菜单里选择「安装应用 / 安装此站点为应用 / 添加到主屏幕」。安装后桌面会出现“铁路货运学习站”图标。</p></div>' +
      '<div><b>iPhone / iPad Safari</b><p>点底部「分享」按钮 → 「添加到主屏幕」→ 确认添加。之后从桌面图标打开。</p></div>' +
      '<div><b>离线使用</b><p>第一次打开并加载完成后，页面资源会缓存在本机。之后没网也能继续刷题，记录保存在本机；恢复网络并打开页面后会自动上传同步。</p></div>' +
      '<p class="v118-hint">如果浏览器没有显示安装入口，请确认网址是 https:// 开头且不是无痕/隐私窗口。</p>' +
      '</div><div class="modal-foot"><button type="button" class="btn btn-primary" data-close>知道了</button></div>');
  }
  function doInstall() {
    if (installPrompt) {
      var p = installPrompt; installPrompt = null;
      try { p.prompt(); p.userChoice.then(function (c) { if (c && c.outcome === 'accepted') B.toast('已安装到桌面'); }); } catch (e) { showInstallGuide(); }
    } else showInstallGuide();
  }

  /* ---------------- 同步透明化 + 本地版本历史 ---------------- */
  function normStore(s) { try { return JSON.parse(JSON.stringify(s || {})); } catch (e) { return {}; } }
  function hashStr(x) { try { return JSON.stringify(x); } catch (e) { return String(x); } }
  function diffListById(before, after, label, out) {
    var bm = {}, am = {};
    (before || []).forEach(function (x) { if (x && (x.id || x.qid)) bm[x.id || x.qid] = x; });
    (after || []).forEach(function (x) { if (x && (x.id || x.qid)) am[x.id || x.qid] = x; });
    var changed = 0, added = 0, removed = 0;
    Object.keys(am).forEach(function (id) { if (!bm[id]) added++; else if (hashStr(bm[id]) !== hashStr(am[id])) changed++; });
    Object.keys(bm).forEach(function (id) { if (!am[id]) removed++; });
    if (added || changed || removed) {
      var p = [];
      if (added) p.push('新增 ' + added); if (changed) p.push('更新 ' + changed); if (removed) p.push('删除 ' + removed);
      out.push(label + '：' + p.join('，'));
    }
  }
  function diffMap(before, after, label, out) {
    before = before || {}; after = after || {};
    var ids = {};
    Object.keys(before).forEach(function (k) { ids[k] = 1; }); Object.keys(after).forEach(function (k) { ids[k] = 1; });
    var a = 0, d = 0, c = 0;
    Object.keys(ids).forEach(function (k) {
      if (before[k] === undefined) a++;
      else if (after[k] === undefined) d++;
      else if (hashStr(before[k]) !== hashStr(after[k])) c++;
    });
    if (a || d || c) { var p = []; if (a) p.push('新增 ' + a); if (c) p.push('更新 ' + c); if (d) p.push('删除 ' + d); out.push(label + '：' + p.join('，')); }
  }
  function mergeSummary(before, after, extra) {
    var out = [];
    before = before || {}; after = after || {}; extra = extra || {};
    diffListById(before.imports, after.imports, '导入题库', out);
    // module details
    try {
      var bm = {}, am = {}, mc = 0, ma = 0, mr = 0;
      (before.imports || []).forEach(function (b) { (b.questions || []).forEach(function (q) { bm[b.id + '::' + q.id] = String(q.module || ''); }); });
      (after.imports || []).forEach(function (b) { (b.questions || []).forEach(function (q) { am[b.id + '::' + q.id] = String(q.module || ''); }); });
      Object.keys(am).forEach(function (k) { if (!(k in bm)) return; if (bm[k] !== am[k]) { if (!bm[k] && am[k]) ma++; else if (bm[k] && !am[k]) mr++; else mc++; } });
      if (ma || mc || mr) { var p = []; if (ma) p.push('新增 ' + ma + ' 题'); if (mc) p.push('调整 ' + mc + ' 题'); if (mr) p.push('清空 ' + mr + ' 题'); out.push('知识点模块：' + p.join('，')); }
    } catch (e) {}
    diffMap(before.answered, after.answered, '答题记录', out);
    diffMap(before.wrong, after.wrong, '错题本', out);
    diffMap(before.fav, after.fav, '收藏', out);
    diffMap(before.qNotes, after.qNotes, '题目笔记', out);
    diffMap(before.notes, after.notes, '笔记', out);
    diffListById(before.wrongFolders, after.wrongFolders, '错题文件夹', out);
    diffListById(before.favFolders, after.favFolders, '收藏文件夹', out);
    diffMap(before.reviewSchedule, after.reviewSchedule, '复习计划', out);
    diffMap(before.sessionSummaries, after.sessionSummaries, 'AI 总结', out);
    diffMap(before.tags, after.tags, '题目标签', out);
    diffMap(before.aiNotes, after.aiNotes, 'AI 解析', out);
    diffListById(before.history, after.history, '练习历史', out);
    var skeys = {};
    Object.keys(before.settings || {}).forEach(function (k) { if (k !== 'lastChangeAt') skeys[k] = 1; });
    Object.keys(after.settings || {}).forEach(function (k) { if (k !== 'lastChangeAt') skeys[k] = 1; });
    var changedSettings = 0;
    Object.keys(skeys).forEach(function (k) { if (hashStr((before.settings || {})[k]) !== hashStr((after.settings || {})[k])) changedSettings++; });
    if (changedSettings) out.push('设置：' + changedSettings + ' 项');
    if (!out.length) out.push('内容已是最新，没有差异');
    if (extra.activePractice) out.push('正在进行的练习保留本机，不被云端覆盖');
    if (extra.aiChanged) out.push('AI 设置 / 规章资料有更新');
    return out;
  }
  function loadSnaps() { try { var a = JSON.parse(localStorage.getItem(SNAP_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function saveSnap(snapshot, label) {
    if (!snapshot) return false;
    var raw;
    try { raw = JSON.stringify(snapshot); } catch (e) { return false; }
    try {
      var arr = loadSnaps();
      if (arr[0] && arr[0].raw === raw) return true;
      // localStorage is limited: always keep the newest version; drop older snapshots until it fits.
      arr.unshift({ id: 's' + Date.now() + Math.random().toString(36).slice(2, 6), at: Date.now(), label: label || '同步版本', raw: raw, savedAt: snapshot.savedAt || 0 });
      arr = arr.slice(0, 5);
      while (arr.length) {
        try {
          localStorage.setItem(SNAP_KEY, JSON.stringify(arr));
          return true;
        } catch (quotaErr) {
          if (arr.length === 1) throw quotaErr;
          arr.pop();
        }
      }
    } catch (e) {
      return false;
    }
    return false;
  }
  function latestSnapBeforeSync() { var a = loadSnaps(); return a.length ? a[0] : null; }
  var pendingBefore = null;
  window.addEventListener('rail-v118-before-sync', function (e) { try { pendingBefore = e.detail && e.detail.before; } catch (err) {} });
  window.RailUpgrade = window.RailUpgrade || {};
  var prevSuccess = window.RailUpgrade.onSyncSuccess;
  window.RailUpgrade.onSyncSuccess = function (d) {
    try {
      if (typeof prevSuccess === 'function') prevSuccess(d);
      d = d || {};
      // Save the pre-merge local version as a recoverable local snapshot.
      if (d.before) saveSnap(d.before, '同步前本机版本');
      var outcome = '已是最新';
      if (d.needsPublish && d.storeChanged) outcome = '双向合并，已上传云端';
      else if (d.needsPublish) outcome = '本机较新，已上传云端';
      else if (d.storeChanged) outcome = '云端较新，已拉取到本机';
      var extra = { activePractice: !!d.activePractice };
      var summary = mergeSummary(pendingBefore || d.before || {}, d.merged || d.before || {}, extra);
      var m = { lastSuccessAt: Date.now(), lastError: '', outcome: outcome, summary: summary, needsPublish: !!d.needsPublish, storeChanged: !!d.storeChanged, remoteSavedAt: d.remoteSavedAt || 0, activePractice: !!d.activePractice };
      writeMeta(m); pendingBefore = null;
    } catch (e) {}
    renderHomeStudy(); renderSyncPanel();
  };
  window.RailUpgrade.onSyncFailure = function (err) {
    try { writeMeta({ lastError: redact(err || '未知错误'), lastFailureAt: Date.now() }); } catch (e) {}
    renderHomeStudy(); renderSyncPanel();
  };

  function restoreSnapshot(id) {
    var arr = loadSnaps(), snap = arr.filter(function (s) { return s.id === id; })[0];
    if (!snap) { B.toast('找不到这个本地版本', 'bad'); return; }
    try {
      var data = JSON.parse(snap.raw);
      B.applyExternalStore(data);
      B.toast('已恢复 ' + fmtTime(snap.at) + ' 的版本，稍后会自动上传到云端');
      renderSyncPanel();
    } catch (e) { B.toast('恢复失败：版本数据损坏', 'bad'); }
  }
  function download(name, text) {
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    } catch (e) { B.toast('导出失败：浏览器不支持', 'bad'); }
  }
  function escapeHtmlFile(s) { return String(s).replace(/<\/script/gi, '<\\/script'); }
  function exportProgressHtml() {
    try {
      var html = document.documentElement.outerHTML;
      var snap = JSON.stringify(B.store).replace(/</g, '\\u003c');
      var ai = window.RailAI && window.RailAI.getSyncData ? window.RailAI.getSyncData() : null;
      var inject = '<script>window.__RAIL_V118_PROGRESS__=' + snap + ';window.__RAIL_AI_PROGRESS__=' + JSON.stringify(ai || {}).replace(/</g, '\\u003c') + ';<\/script>';
      var doc = '<!doctype html>\n' + html;
      doc = doc.replace('</head>', inject + '</head>');
      doc = doc.replace('</body>', '<script>try{if(window.__RAIL_V118_PROGRESS__ && window.__railV118Bridge){window.__railV118Bridge.applyExternalStore(window.__RAIL_V118_PROGRESS__); if(window.RailAI && window.RailAI.applySyncData && window.__RAIL_AI_PROGRESS__) window.RailAI.applySyncData(window.__RAIL_AI_PROGRESS__);}}catch(e){}<\/script></body>');
      download('railway-study-progress-' + new Date().toISOString().slice(0, 10) + '.html', doc);
    } catch (e) { B.toast('导出带进度 HTML 失败：' + (e && e.message || e), 'bad'); }
  }
  function exportAllBackup() { download('railway-study-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify({ at: Date.now(), store: B.store, ai: window.RailAI && window.RailAI.getSyncData ? window.RailAI.getSyncData() : null }, null, 2)); }
  function readBackupFile(file) {
    var fr = new FileReader();
    fr.onload = function () {
      try {
        var o = JSON.parse(String(fr.result || ''));
        if (o && o.store) { B.applyExternalStore(o.store); if (o.ai && window.RailAI && window.RailAI.applySyncData) window.RailAI.applySyncData(o.ai); B.toast('备份已导入，稍后自动同步'); renderSyncPanel(); }
        else if (o && o.imports) { B.applyExternalStore(o); B.toast('备份已导入'); renderSyncPanel(); }
        else B.toast('这不是有效的学习备份文件', 'bad');
      } catch (e) { B.toast('读取备份失败：文件格式不正确', 'bad'); }
    };
    fr.readAsText(file);
  }
  function renderSyncPanel() {
    var panel = $('#v118SyncPanel'); if (!panel) return;
    var m = readMeta(), info = B.getSyncInfo ? B.getSyncInfo() : {};
    var s = syncStatusText();
    var snaps = loadSnaps();
    panel.innerHTML = '<div class="v118-sync-panel ' + s.cls + '"><div class="v118-sync-detail">' + E(s.text) + '</div>' +
      '<div class="v118-hint">' + (m.lastSuccessAt ? '最近一次合并摘要：' : '') + '</div>' +
      '<ul class="v118-sync-summary">' + ((m.summary && m.summary.length ? m.summary : ['尚无合并记录，完成一次同步后会显示这里。']).map(function (x) { return '<li>' + E(x) + '</li>'; }).join('')) + '</ul>' +
      '<div class="v118-sync-history"><b>最近同步版本</b>' + (snaps.length ? snaps.map(function (x) {
        return '<div class="v118-snap-row"><span>' + fmtTime(x.at) + ' · ' + E(x.label) + '</span><button type="button" class="v118-mini-btn" data-v118-restore-snapshot="' + E(x.id) + '">恢复此版本</button></div>';
      }).join('') : '<p>完成同步后会自动保留最近几个同步前版本（受本机存储空间限制）。</p>') + '</div>' +
      '<div class="v118-sync-actions"><b>导出与导入</b><p class="v118-hint">导出的是当前学习数据和 AI 设置，可复制到其他设备或留作备份。</p>' +
        '<div class="v118-row-btns"><button type="button" class="v118-mini-btn" id="v118ExportJson">导出进度备份（JSON）</button><button type="button" class="v118-mini-btn" id="v118ImportBackupBtn">导入进度备份</button><button type="button" class="v118-mini-btn" id="v118ExportHtml">导出带进度 HTML</button></div>' +
        '<input type="file" id="v118ImportBackupFile" accept=".json,application/json" hidden>' +
      '</div>' +
      (info.configured ? '<div class="v118-hint">当前同步码：' + E(String((localStorage.getItem('rail_sync_pureshare_gist_v1') || '')).slice(0, 12) || '未填写') + '…（仅显示同步码前12位）</div>' : '') +
      '</div>';
    var btn = $('#v118ImportBackupBtn'); var file = $('#v118ImportBackupFile');
    if (btn && file) btn.addEventListener('click', function () { file.click(); });
    if (file) file.addEventListener('change', function () { if (file.files && file.files[0]) readBackupFile(file.files[0]); file.value = ''; });
  }
  function openSyncDialogV118() { B.openSyncDialog(); setTimeout(renderSyncPanel, 30); }

  /* ---------------- 全局事件和初始化 ---------------- */
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var el;
    if ((el = t.closest('#v118TodayReviewBtn'))) { startReview(computeStudy().today, '今日复习 · 20 题计划'); return; }
    if ((el = t.closest('#v118WeakBtn'))) { var s = computeStudy(); if (!s.weak.length) { B.toast('还没有薄弱知识点数据，先做几道题吧'); return; } modulePractice(s.weak[0].name); return; }
    if ((el = t.closest('#v118ReviewBtn'))) { openReviewReport(); return; }
    if ((el = t.closest('#v118InstallBtn'))) { doInstall(); return; }
    if ((el = t.closest('#v118SyncOpen'))) { openSyncDialogV118(); return; }
    if ((el = t.closest('[data-v118-module-practice]'))) { modulePractice(el.getAttribute('data-v118-module-practice')); return; }
    if ((el = t.closest('#v118ResultAiBtn'))) { generateResultSummary(); return; }
    if ((el = t.closest('[data-v118-rename-bank]'))) { e.preventDefault(); e.stopPropagation(); var card = el.closest('[data-import-id]'); if (card) renameBank(card.getAttribute('data-import-id')); return; }
    if ((el = t.closest('[data-v118-rename-bank-title]'))) { e.preventDefault(); e.stopPropagation(); renameBank(el.getAttribute('data-v118-rename-bank-title'), true); return; }
    if ((el = t.closest('[data-v118-restore-snapshot]'))) { restoreSnapshot(el.getAttribute('data-v118-restore-snapshot')); return; }
    if ((el = t.closest('#v118ExportJson'))) { exportAllBackup(); return; }
    if ((el = t.closest('#v118ExportHtml'))) { exportProgressHtml(); return; }
  });

  document.addEventListener('rail-v118-view', function (e) {
    var v = e.detail && e.detail.view;
    setTimeout(function () {
      if (v === 'home') { homeSig = ''; renderHomeStudy(); }
      if (v === 'banks') enhanceBankCards();
      if (v === 'result') { renderResultSummary(); setTimeout(renderResultSummary, 30); }
    }, 0);
  });

  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; homeSig = ''; renderHomeStudy(); });
  window.addEventListener('appinstalled', function () { installPrompt = null; homeSig = ''; renderHomeStudy(); B.toast('已安装到桌面，可离线使用'); });
  window.addEventListener('online', function () { homeSig = ''; renderHomeStudy(); });

  function initV118() {
    try { if (window.RailAI && window.RailAI.close) {} } catch (e) {}
    var view = $('#view-home');
    if (view) {
      if (window.MutationObserver) {
        var mo = new MutationObserver(function () { enhanceBankCards(); var mt = $('#modalRoot'); if (mt && mt.children.length) enhanceSyncModal(); });
        var bc = $('#bankContent'); if (bc) mo.observe(bc, { childList: true, subtree: true });
        var mr = $('#modalRoot'); if (mr) mo.observe(mr, { childList: true });
      }
      enhanceBankCards();
      renderHomeStudy();
      setInterval(function () { if (B.state.view === 'home') renderHomeStudy(); }, 1800);
    }
    try {
      if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(function (reg) {
          if (reg && typeof reg.update === 'function') reg.update().catch(function () {});
        }).catch(function () {});
      }
    } catch (e) {}
  }
  function enhanceSyncModal() {
    var root = $('#modalRoot'); if (!root || !root.children.length) return;
    var modal = root.querySelector('.modal'); if (!modal) return;
    if (modal.querySelector('#syncTokenInput')) {
      var body = modal.querySelector('.v118-sync-panel');
      if (!body) {
        var anchor = modal.querySelector('#syncCloudState') || modal.querySelector('.modal-body') || modal;
        var box = document.createElement('div'); box.id = 'v118SyncPanel'; box.className = 'v118-sync-panel-wrap';
        if (anchor.id === 'syncCloudState') anchor.insertAdjacentElement('afterend', box); else anchor.appendChild(box);
        renderSyncPanel();
      }
    }
  }

  // Expose modest bridge for the AI module script and tests.
  window.V118 = window.V118 || {};
  window.V118 = Object.assign(window.V118, {
    computeStudy: computeStudy, renderHomeStudy: renderHomeStudy, modulePractice: modulePractice, startReview: startReview,
    askText: askText, renameBank: renameBank, findBank: findBank, readMeta: readMeta, redact: redact,
    refresh: function () { homeSig = ''; resultSig = ''; renderHomeStudy(); enhanceBankCards(); var p = $('#resultAiPanel'); if (p) p.dataset.v118Built = ''; renderResultSummary(); renderSyncPanel(); },
    writeMeta: writeMeta,
    init: initV118
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(initV118, 0); });
  else setTimeout(initV118, 0);
})();
