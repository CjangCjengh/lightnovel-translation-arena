(() => {
  const STORAGE_KEYS = {
    annotator: 'lna_annotator_v1',
    theme: 'lna_theme_v1',
    font: 'lna_font_v1',
    size: 'lna_size_v1',
    layout: 'lna_layout_v2',
    quote: 'lna_quote_v1',
    selectedIds: 'lna_selected_ids_v1',
    selectedBooks: 'lna_selected_books_v1',
    voterToken: 'lna_voter_token_v1',
    lastSubToken: 'lna_last_sub_token_v1',
    lastContribToken: 'lna_last_contrib_token_v1',
    sessionId: 'lna_session_id_v1',
    sessionCount: 'lna_session_count_v1',
    adminToken: 'lna_admin_token_v1',
  };

  const state = {
    tab: 'arena',
    annotator: null, // { annotator_id, nickname, recovery_code, votes_count }
    participants: [],
    arenaBooks: [], // [{ series_ja, title_zh, search_aliases, translators_text, passage_count }]
    selectedIds: [], // empty = default smart mode
    draftSelectedIds: new Set(),
    participantQuery: '',
    selectedBooks: [], // empty = all books; array of series_ja
    draftSelectedBooks: new Set(),
    arenaBookQuery: '',
    voterToken: '',
    corpusBooks: [], // full 1,108 parallel corpus catalog
    corpusLoaded: false,
    corpusFilter: 'unadded', // 'unadded' | 'all' | 'mine' | 'in_arena'
    corpusSort: 'votes', // 'votes' | 'vols' | 'title'
    corpusQuery: '',
    corpusPageSize: 48,
    corpusVisibleCount: 48,
    sessionId: sessionStorage.getItem(STORAGE_KEYS.sessionId) || randomSessionId(),
    sessionCount: parseInt(sessionStorage.getItem(STORAGE_KEYS.sessionCount) || '0', 10) || 0,
    currentMatch: null, // { assignment_id, passage, left_paragraphs, right_paragraphs }
    matchLoadedAt: 0,
    votedReveal: null,
    votingBusy: false,
    layout: localStorage.getItem(STORAGE_KEYS.layout) || 'stacked',
    quoteStyle: localStorage.getItem(STORAGE_KEYS.quote) || 'corner', // 'corner' | 'curly'
    diffEnabled: false,
    peekJaRows: new Set(),
    lineNotes: new Map(), // idx -> { preference: 'left'|'right'|'both_bad'|null, comment: string }
    editingLineIdx: null,
    lbFilter: 'all',
    lbData: null,
    submitMode: 'agent', // 'agent' | 'human'
    hcExtracted: {
      ja: null, // { filename, text, charCount, lineCount }
      zh: null,
    },
    hcParsing: { ja: false, zh: false },
    adminToken: sessionStorage.getItem(STORAGE_KEYS.adminToken) || '',
  };

  function randomSessionId() {
    const id = 'sess_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    sessionStorage.setItem(STORAGE_KEYS.sessionId, id);
    return id;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const box = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  async function apiFetch(path, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (state.annotator?.recovery_code) {
      headers['X-Annotator-Code'] = state.annotator.recovery_code;
    }
    if (state.voterToken) {
      headers['X-Voter-Token'] = state.voterToken;
    }
    if (state.adminToken) {
      headers['X-Admin-Token'] = state.adminToken;
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `请求失败 (${resp.status})`);
    }
    return data;
  }

  // --- Quote Formatting & Character LCS Diff ---
  function applyQuoteStyle(text) {
    if (state.quoteStyle === 'curly') {
      return text
        .replace(/「/g, '“')
        .replace(/」/g, '”')
        .replace(/『/g, '‘')
        .replace(/』/g, '’');
    }
    return text;
  }

  function computeDiffHtmlPair(strA, strB) {
    const a = Array.from(strA);
    const b = Array.from(strB);
    if (a.length * b.length > 160000) {
      return [escapeHtml(strA), escapeHtml(strB)];
    }
    const n = a.length;
    const m = b.length;
    const dp = new Uint16Array((n + 1) * (m + 1));
    const w = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * w + j] = dp[(i + 1) * w + (j + 1)] + 1;
        } else {
          const d1 = dp[(i + 1) * w + j];
          const d2 = dp[i * w + (j + 1)];
          dp[i * w + j] = d1 >= d2 ? d1 : d2;
        }
      }
    }

    const markA = new Uint8Array(n);
    const markB = new Uint8Array(m);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        markA[i] = 1;
        markB[j] = 1;
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
        i++;
      } else {
        j++;
      }
    }

    const buildSpan = (chars, keepMask) => {
      let html = '';
      let inDiff = false;
      for (let k = 0; k < chars.length; k++) {
        const isDiff = keepMask[k] === 0;
        if (isDiff && !inDiff) {
          html += '<span class="diff-tok">';
          inDiff = true;
        } else if (!isDiff && inDiff) {
          html += '</span>';
          inDiff = false;
        }
        html += escapeHtml(chars[k]);
      }
      if (inDiff) html += '</span>';
      return html;
    };

    return [buildSpan(a, markA), buildSpan(b, markB)];
  }

  // --- Theme & Reading Preferences ---
  function initPreferences() {
    const savedTheme = localStorage.getItem(STORAGE_KEYS.theme) || 'paper';
    setTheme(savedTheme);

    const savedFont = localStorage.getItem(STORAGE_KEYS.font) || 'serif';
    setFont(savedFont);

    const savedSize = localStorage.getItem(STORAGE_KEYS.size) || 'md';
    setSize(savedSize);

    setLayout(state.layout);
    updateQuoteBtnLabel();

    try {
      const savedSel = JSON.parse(localStorage.getItem(STORAGE_KEYS.selectedIds) || '[]');
      if (Array.isArray(savedSel)) state.selectedIds = savedSel;
    } catch {
      state.selectedIds = [];
    }
    state.draftSelectedIds = new Set(state.selectedIds);

    try {
      const savedBooks = JSON.parse(localStorage.getItem(STORAGE_KEYS.selectedBooks) || '[]');
      if (Array.isArray(savedBooks)) state.selectedBooks = savedBooks;
    } catch {
      state.selectedBooks = [];
    }
    state.draftSelectedBooks = new Set(state.selectedBooks);

    let vt = localStorage.getItem(STORAGE_KEYS.voterToken) || '';
    if (!vt || vt.length < 16) {
      vt = 'lna_vt_' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(STORAGE_KEYS.voterToken, vt);
    }
    state.voterToken = vt;

    const lastSub = localStorage.getItem(STORAGE_KEYS.lastSubToken);
    if (lastSub) {
      document.getElementById('agLookupToken').value = lastSub;
    }
    const lastContrib = localStorage.getItem(STORAGE_KEYS.lastContribToken);
    if (lastContrib) {
      const hcTok = document.getElementById('hcLookupToken');
      if (hcTok) hcTok.value = lastContrib;
    }
  }

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEYS.theme, theme);
    document.getElementById('btnThemeToggle').textContent = theme === 'dark' ? '暖纸' : '夜间';
  }

  function setFont(font) {
    document.body.classList.remove('font-serif', 'font-sans');
    document.body.classList.add(font === 'sans' ? 'font-sans' : 'font-serif');
    localStorage.setItem(STORAGE_KEYS.font, font);
    document.getElementById('btnFontToggle').textContent = font === 'sans' ? '字体：黑体' : '字体：衬线';
  }

  function setSize(sz) {
    document.body.classList.remove('size-sm', 'size-md', 'size-lg');
    document.body.classList.add(`size-${sz}`);
    localStorage.setItem(STORAGE_KEYS.size, sz);
    document.querySelectorAll('[data-size]').forEach((b) => {
      b.classList.toggle('active', b.dataset.size === sz);
    });
  }

  function setLayout(layout) {
    state.layout = layout;
    localStorage.setItem(STORAGE_KEYS.layout, layout);
    const surf = document.getElementById('comparisonSurface');
    surf.classList.remove('layout-three-col', 'layout-two-col', 'layout-stacked');
    surf.classList.add(`layout-${layout}`);
    document.querySelectorAll('[data-layout]').forEach((b) => {
      b.classList.toggle('active', b.dataset.layout === layout);
    });
    renderMatchParagraphs();
  }

  function updateQuoteBtnLabel() {
    document.getElementById('btnQuoteStyle').textContent =
      state.quoteStyle === 'curly' ? '引号：“”' : '引号：「」';
  }

  // --- Annotator Identity Management ---
  async function initAnnotator() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.annotator);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.recovery_code) {
          state.annotator = parsed;
          const verified = await apiFetch('/api/annotator/me').catch(() => null);
          if (verified) {
            state.annotator.nickname = verified.nickname;
            state.annotator.votes_count = verified.votes_count;
            localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
          } else {
            state.annotator = null;
            localStorage.removeItem(STORAGE_KEYS.annotator);
          }
        }
      }
    } catch {
      state.annotator = null;
    }
    renderAnnotatorUI();
  }

  function renderAnnotatorUI() {
    const pill = document.getElementById('btnAnnotatorBadge');
    const lbl = document.getElementById('annotatorLabel');
    const curBox = document.getElementById('currentIdentityBox');

    if (state.annotator) {
      pill.classList.add('logged-in');
      lbl.textContent = `标注者：${state.annotator.nickname}`;
      curBox.classList.remove('hidden');
      document.getElementById('curIdNickname').textContent = state.annotator.nickname;
      document.getElementById('curIdVotes').textContent = state.annotator.votes_count ?? 0;
      document.getElementById('curIdCode').textContent = state.annotator.recovery_code;
    } else {
      pill.classList.remove('logged-in');
      lbl.textContent = '设置标注者 ID';
      curBox.classList.add('hidden');
    }

    document.getElementById('sessionCountNum').textContent = String(state.sessionCount);
    document.getElementById('btnFinishSession').disabled = state.sessionCount === 0;
    const btnFinishRev = document.getElementById('btnFinishFromReveal');
    if (btnFinishRev) btnFinishRev.disabled = state.sessionCount === 0;
  }

  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  // --- Participants, Arena Books & Filter UI ---
  function safeExternalUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    return /^https?:\/\//i.test(trimmed) ? escapeHtml(trimmed) : '';
  }

  function matchesBookQuery(book, rawQuery) {
    const q = (rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    const hay = `${book.title_zh || ''} ${book.series_ja || ''} ${book.search_aliases || ''} ${book.translators_text || ''} ${book.bookwalker_url || ''}`.toLowerCase();
    const parts = q.split(/\s+/).filter(Boolean);
    return parts.every((tok) => hay.includes(tok));
  }

  function matchesParticipantQuery(p, rawQuery) {
    const q = (rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    const tierTxt =
      p.model_tier === 'fan'
        ? '个人译者 民间译者'
        : p.kind === 'tw_translator'
          ? '台版官翻 台版译者'
          : p.model_tier === 'local'
            ? '本地专模 轻量'
            : p.model_tier === 'community'
              ? '社区模型'
              : '旗舰 ai';
    const hay = `${p.display_name || ''} ${p.model_name || ''} ${p.reasoning_effort || ''} ${p.translator_name || ''} ${p.submitter_name || ''} ${tierTxt}`.toLowerCase();
    const parts = q.split(/\s+/).filter(Boolean);
    return parts.every((tok) => hay.includes(tok));
  }

  async function loadParticipants() {
    const data = await apiFetch('/api/participants');
    state.participants = data.participants || [];
    state.arenaBooks = data.arena_books || [];

    const validSet = new Set(state.participants.map((p) => p.id));
    state.selectedIds = state.selectedIds.filter((id) => validSet.has(id));
    state.draftSelectedIds = new Set(state.selectedIds);

    if (state.arenaBooks.length > 0) {
      const validBookSet = new Set(state.arenaBooks.map((b) => b.series_ja));
      state.selectedBooks = state.selectedBooks.filter((s) => validBookSet.has(s));
    }
    state.draftSelectedBooks = new Set(state.selectedBooks);

    renderFilterCheckboxes();
    renderArenaBookFilter();
    renderFilterSummaryBanner();
  }

  function renderArenaBookFilter() {
    const listBox = document.getElementById('filterListBooks');
    const barBox = document.getElementById('selectedBooksBar');
    if (!listBox || !barBox) return;

    const bookMap = new Map(state.arenaBooks.map((b) => [b.series_ja, b]));
    const draftArr = Array.from(state.draftSelectedBooks)
      .map((s) => bookMap.get(s))
      .filter(Boolean);

    if (draftArr.length > 0) {
      const totalPsgs = draftArr.reduce((acc, b) => acc + (b.passage_count || 0), 0);
      barBox.classList.remove('hidden');
      barBox.innerHTML =
        `<span class="selected-books-summary">已选 ${draftArr.length} 部（共 ${totalPsgs} 题）：</span>` +
        draftArr
          .map(
            (b) =>
              `<button type="button" class="selected-book-pill" data-remove-book="${escapeHtml(b.series_ja)}" title="点击移除">
                <span>${escapeHtml(b.title_zh)}</span><span>✕</span>
              </button>`
          )
          .join('');
      barBox.querySelectorAll('[data-remove-book]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.draftSelectedBooks.delete(btn.dataset.removeBook);
          renderArenaBookFilter();
        });
      });
    } else {
      barBox.classList.add('hidden');
      barBox.innerHTML = '';
    }

    const q = state.arenaBookQuery.trim();
    const filtered = state.arenaBooks.filter((b) => matchesBookQuery(b, q));

    if (filtered.length === 0) {
      listBox.innerHTML = `
        <div class="empty-hint" style="grid-column:1/-1;padding:18px">
          <div>当前题库未收录「<strong>${escapeHtml(q)}</strong>」</div>
          <div style="margin-top:8px">
            <button type="button" id="btnEmptyJumpSuggest" class="btn-outline btn-xs link-accent-btn">
              去语料书目搜索并提名 ↗
            </button>
          </div>
        </div>
      `;
      const jumpBtn = document.getElementById('btnEmptyJumpSuggest');
      if (jumpBtn) {
        jumpBtn.addEventListener('click', () => jumpToBookSuggestions(q));
      }
      return;
    }

    listBox.innerHTML = filtered
      .map((b) => {
        const checked = state.draftSelectedBooks.has(b.series_ja);
        const showJa = b.series_ja && b.series_ja !== b.title_zh;
        const tip = [b.title_zh, showJa ? `日文原名：${b.series_ja}` : '', b.translators_text ? `台版译者：${b.translators_text}` : '']
          .filter(Boolean)
          .join('\n');
        return `
          <label class="chk-item book-chk-item" title="${escapeHtml(tip)}">
            <span class="chk-item-left" style="align-items:flex-start;min-width:0">
              <input type="checkbox" class="arena-book-chk" value="${escapeHtml(b.series_ja)}" ${checked ? 'checked' : ''} style="margin-top:3px" />
              <span class="book-chk-titles">
                <span class="book-chk-zh">${escapeHtml(b.title_zh)}</span>
                ${showJa ? `<span class="book-chk-ja">${escapeHtml(b.series_ja)}</span>` : ''}
              </span>
            </span>
            <span class="chk-count" style="flex-shrink:0">${b.passage_count}题</span>
          </label>
        `;
      })
      .join('');

    listBox.querySelectorAll('.arena-book-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (chk.checked) state.draftSelectedBooks.add(chk.value);
        else state.draftSelectedBooks.delete(chk.value);
        renderArenaBookFilter();
      });
    });
  }

  function renderFilterCheckboxes() {
    const modelsBox = document.getElementById('filterListModels');
    const localBox = document.getElementById('filterListLocalModels');
    const twBox = document.getElementById('filterListTw');
    const barBox = document.getElementById('selectedParticipantsBar');

    const pMap = new Map(state.participants.map((p) => [p.id, p]));
    const draftArr = Array.from(state.draftSelectedIds)
      .map((id) => pMap.get(id))
      .filter(Boolean);

    if (barBox) {
      if (draftArr.length > 0) {
        barBox.classList.remove('hidden');
        barBox.innerHTML =
          `<span class="selected-books-summary">已选 ${draftArr.length} 项：</span>` +
          draftArr
            .map(
              (p) =>
                `<button type="button" class="selected-book-pill" data-remove-participant="${escapeHtml(p.id)}" title="点击移除">
                  <span>${escapeHtml(p.display_name)}</span><span>✕</span>
                </button>`
            )
            .join('');
        barBox.querySelectorAll('[data-remove-participant]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.draftSelectedIds.delete(btn.dataset.removeParticipant);
            renderFilterCheckboxes();
          });
        });
      } else {
        barBox.classList.add('hidden');
        barBox.innerHTML = '';
      }
    }

    const q = state.participantQuery.trim();
    const makeItem = (p) => `
      <label class="chk-item">
        <span class="chk-item-left">
          <input type="checkbox" class="participant-chk" value="${escapeHtml(p.id)}" ${state.draftSelectedIds.has(p.id) ? 'checked' : ''} />
          <span>${escapeHtml(p.display_name)}</span>
        </span>
        <span class="chk-count">${p.passage_count}题</span>
      </label>
    `;
    const emptyNote = '<div style="font-size:12px;color:var(--ink-muted);padding:4px 2px">无匹配项</div>';

    modelsBox.innerHTML =
      state.participants
        .filter((p) => p.kind === 'model' && p.model_tier !== 'local' && matchesParticipantQuery(p, q))
        .map(makeItem)
        .join('') || emptyNote;

    if (localBox) {
      const allLocal = state.participants.filter((p) => p.kind === 'model' && p.model_tier === 'local');
      localBox.innerHTML =
        allLocal.length === 0
          ? '<div style="font-size:12px;color:var(--ink-muted)">暂无本地专模</div>'
          : allLocal.filter((p) => matchesParticipantQuery(p, q)).map(makeItem).join('') || emptyNote;
    }

    twBox.innerHTML =
      state.participants
        .filter((p) => p.kind === 'tw_translator' && p.model_tier !== 'fan' && matchesParticipantQuery(p, q))
        .sort((a, b) => (a.translator_name || a.display_name).localeCompare(b.translator_name || b.display_name, 'zh-CN'))
        .map(makeItem)
        .join('') || `<div style="font-size:12px;color:var(--ink-muted);padding:4px 2px;grid-column:1/-1">无匹配译者</div>`;

    const fanSec = document.getElementById('fanFilterSection');
    const fanBox = document.getElementById('filterListFan');
    if (fanSec && fanBox) {
      const allFan = state.participants.filter((p) => p.model_tier === 'fan');
      if (allFan.length === 0) {
        fanSec.classList.add('hidden');
        fanBox.innerHTML = '';
      } else {
        fanSec.classList.remove('hidden');
        fanBox.innerHTML =
          allFan
            .filter((p) => matchesParticipantQuery(p, q))
            .sort((a, b) => (a.translator_name || a.display_name).localeCompare(b.translator_name || b.display_name, 'zh-CN'))
            .map(makeItem)
            .join('') || `<div style="font-size:12px;color:var(--ink-muted);padding:4px 2px;grid-column:1/-1">无匹配个人译者</div>`;
      }
    }

    document.querySelectorAll('#filterDrawer .participant-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (chk.checked) state.draftSelectedIds.add(chk.value);
        else state.draftSelectedIds.delete(chk.value);
        renderFilterCheckboxes();
      });
    });
  }

  function renderFilterSummaryBanner() {
    const badge = document.getElementById('filterModeBadge');
    const desc = document.getElementById('filterModeDesc');
    const btnModel = document.getElementById('btnToggleFilter');
    const btnBook = document.getElementById('btnToggleBookFilter');

    const hasModels = state.selectedIds.length > 0;
    const hasBooks = state.selectedBooks.length > 0;

    if (btnBook) {
      btnBook.textContent = hasBooks ? `自选书籍 (${state.selectedBooks.length})` : '自选书籍';
      btnBook.classList.toggle('filter-active', hasBooks);
    }
    if (btnModel) {
      btnModel.textContent = hasModels ? `自选模型 / 译者 (${state.selectedIds.length})` : '自选模型 / 译者';
      btnModel.classList.toggle('filter-active', hasModels);
    }

    const bookMap = new Map(state.arenaBooks.map((b) => [b.series_ja, b]));
    const pickedBookObjs = state.selectedBooks.map((s) => bookMap.get(s)).filter(Boolean);
    const totalBookPsgs = pickedBookObjs.reduce((acc, b) => acc + (b.passage_count || 0), 0);
    const sampleBookNames = pickedBookObjs
      .slice(0, 3)
      .map((b) => `《${b.title_zh}》`)
      .join('、');
    const bookSummaryTxt =
      pickedBookObjs.length <= 3
        ? `限定 ${sampleBookNames}（共 ${totalBookPsgs} 题）`
        : `限定 ${sampleBookNames} 等 ${pickedBookObjs.length} 部作品（共 ${totalBookPsgs} 题）`;

    if (!hasModels && !hasBooks) {
      badge.textContent = '默认抽样';
      badge.classList.remove('custom');
      desc.textContent = '50% 台版 vs 旗舰 AI · 50% 旗舰 AI 对战';
    } else if (hasBooks && !hasModels) {
      badge.textContent = `自选书籍 (${state.selectedBooks.length})`;
      badge.classList.add('custom');
      desc.textContent = `${bookSummaryTxt} · 50% 台版 vs 旗舰 AI / 50% 旗舰 AI 对战`;
    } else if (!hasBooks && hasModels) {
      badge.textContent = `自选盲评 (${state.selectedIds.length})`;
      badge.classList.add('custom');
      const names = state.selectedIds
        .map((id) => state.participants.find((p) => p.id === id)?.display_name || id)
        .slice(0, 5);
      desc.textContent =
        `限定 ${names.join('、')}` +
        (state.selectedIds.length > 5 ? ` 等 ${state.selectedIds.length} 项` : '');
    } else {
      badge.textContent = '定向盲评';
      badge.classList.add('custom');
      const names = state.selectedIds
        .map((id) => state.participants.find((p) => p.id === id)?.display_name || id)
        .slice(0, 3);
      desc.textContent =
        `${bookSummaryTxt} × ${names.join('、')}` +
        (state.selectedIds.length > 3 ? ` 等 ${state.selectedIds.length} 个模型/译者` : '');
    }
  }

  // --- Arena Match Loading & Rendering ---
  async function loadNextMatch() {
    if (!state.annotator) {
      openModal('modalAnnotator');
      return;
    }

    const alertBox = document.getElementById('arenaAlert');
    alertBox.classList.add('hidden');
    document.getElementById('psgBookTitle').textContent = '正在抽取段落…';
    document.getElementById('paragraphRows').innerHTML =
      '<div style="padding:36px;text-align:center;color:var(--ink-muted)">正在加载盲评译文…</div>';

    // Reset post-vote UI
    state.votedReveal = null;
    state.voteRevoked = false;
    state.peekJaRows.clear();
    state.lineNotes.clear();
    state.editingLineIdx = null;
    updateLineNoteCountHint();
    document.getElementById('voteFormArea').classList.remove('hidden');
    document.getElementById('voteRevealArea').classList.add('hidden');
    document.getElementById('revealBadgeA').classList.add('hidden');
    document.getElementById('revealBadgeB').classList.add('hidden');
    document.getElementById('voteReasonInput').value = '';
    document.getElementById('reasonDrawer').classList.remove('mobile-open');
    document.getElementById('btnToggleMobileReason').textContent = '+ 选填评判理由';
    document.querySelectorAll('#quickReasonTags .tag-chip').forEach((c) => c.classList.remove('selected'));

    try {
      const data = await apiFetch('/api/match/next', {
        method: 'POST',
        body: JSON.stringify({
          session_id: state.sessionId,
          selected_participant_ids: state.selectedIds.length > 0 ? state.selectedIds : null,
          selected_series: state.selectedBooks.length > 0 ? state.selectedBooks : null,
        }),
      });

      state.currentMatch = data;
      state.matchLoadedAt = Date.now();
      renderCurrentMatchMeta();
      renderMatchParagraphs();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      document.getElementById('paragraphRows').innerHTML = '';
      alertBox.textContent = err.message;
      alertBox.classList.remove('hidden');
    }
  }

  function renderCurrentMatchMeta() {
    const m = state.currentMatch;
    if (!m) return;
    const p = m.passage;
    document.getElementById('psgIdTag').textContent = p.id;
    document.getElementById('psgBookTitle').textContent = `《${p.series_zh}》`;
    document.getElementById('psgStats').textContent = `共 ${p.line_count} 段 · 原文 ${p.char_count_ja} 字`;
    document.getElementById('psgContextText').textContent = p.context_note || '—';

    const glBox = document.getElementById('psgGlossaryList');
    const glBar = document.getElementById('psgGlossaryBar');
    if (Array.isArray(p.glossary) && p.glossary.length > 0) {
      glBar.classList.remove('hidden');
      glBox.innerHTML = p.glossary
        .map(
          (g) =>
            `<span class="glossary-chip"><span>${escapeHtml(g.ja)}</span><span>→</span><strong>${escapeHtml(g.zh)}</strong></span>`
        )
        .join('');
    } else {
      glBar.classList.add('hidden');
    }
  }

  function getActiveLineCommentsArray() {
    const out = [];
    for (const [idx, val] of state.lineNotes.entries()) {
      const pref = val?.preference || null;
      const comment = (val?.comment || '').trim();
      if (pref || comment) {
        out.push({ line_index: idx, preference: pref, comment });
      }
    }
    out.sort((a, b) => a.line_index - b.line_index);
    return out;
  }

  function updateLineNoteCountHint() {
    const cnt = getActiveLineCommentsArray().length;
    let badge = document.getElementById('lineNotesCountHint');
    if (!badge) {
      const reasonInput = document.getElementById('voteReasonInput');
      if (reasonInput && reasonInput.parentElement) {
        badge = document.createElement('div');
        badge.id = 'lineNotesCountHint';
        badge.className = 'line-notes-count-hint hidden';
        reasonInput.parentElement.insertBefore(badge, reasonInput);
      }
    }
    if (badge) {
      if (cnt > 0) {
        badge.textContent = `已记录 ${cnt} 处单段批注`;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
    const mobToggle = document.getElementById('btnToggleMobileReason');
    if (mobToggle && !document.getElementById('reasonDrawer')?.classList.contains('mobile-open')) {
      mobToggle.textContent = cnt > 0 ? `+ 选填理由（含 ${cnt} 处单段批注）` : '+ 选填评判理由';
    }
  }

  function formatLinePrefLabel(pref) {
    if (pref === 'left') return '此段 A 更好';
    if (pref === 'right') return '此段 B 更好';
    if (pref === 'both_bad') return '此段都有问题';
    return '';
  }

  function renderMatchParagraphs() {
    const m = state.currentMatch;
    const container = document.getElementById('paragraphRows');
    if (!m) return;

    const jaList = m.passage.ja_paragraphs || [];
    const leftList = m.left_paragraphs || [];
    const rightList = m.right_paragraphs || [];
    const count = jaList.length;
    const isMobileViewport = window.matchMedia('(max-width: 768px)').matches;
    const canAnnotate = !state.votedReveal;

    const rowsHtml = [];
    for (let i = 0; i < count; i++) {
      const ja = jaList[i] || '';
      const dispA = applyQuoteStyle(leftList[i] || '');
      const dispB = applyQuoteStyle(rightList[i] || '');

      let htmlA = escapeHtml(dispA);
      let htmlB = escapeHtml(dispB);
      if (state.diffEnabled) {
        [htmlA, htmlB] = computeDiffHtmlPair(dispA, dispB);
      }

      const showPeek = state.layout === 'two-col' && state.peekJaRows.has(i);
      const peekHtml = showPeek && !isMobileViewport ? `<div class="inline-ja-peek">${escapeHtml(ja)}</div>` : '';

      const note = state.lineNotes.get(i);
      const hasNote = Boolean(note && (note.preference || (note.comment && note.comment.trim())));
      const isEditing = canAnnotate && state.editingLineIdx === i;

      const peekBtnHtml =
        state.layout === 'two-col'
          ? `<button type="button" class="peek-ja-trigger" data-peek-idx="${i}">${showPeek ? '收起原文' : '原文'}</button>`
          : '';
      const noteTriggerHtml =
        canAnnotate && !isEditing
          ? `<button type="button" class="line-note-trigger ${hasNote ? 'has-note' : ''}" data-note-idx="${i}" title="可选：针对这一段单独评价"><span class="trig-full">${
              hasNote ? '✓ 已点评' : '+ 点评此段'
            }</span><span class="trig-short">${hasNote ? '✓已评' : '+点评'}</span></button>`
          : '';

      let bottomBarHtml = '';
      if (isEditing) {
        const curPref = note?.preference || '';
        const curComment = note?.comment || '';
        bottomBarHtml = `
          <div class="line-note-editor" data-editor-idx="${i}">
            <div class="line-note-Controls">
              <span class="line-note-lbl">第 ${i + 1} 段单句评价：</span>
              <div class="line-pref-group">
                <button type="button" class="line-pref-btn ${curPref === 'left' ? 'active-left' : ''}" data-pref="left">A 更好</button>
                <button type="button" class="line-pref-btn ${curPref === 'right' ? 'active-right' : ''}" data-pref="right">B 更好</button>
                <button type="button" class="line-pref-btn ${curPref === 'both_bad' ? 'active-bad' : ''}" data-pref="both_bad">都有硬伤</button>
              </div>
              <input
                type="text"
                class="line-note-input"
                maxlength="300"
                value="${escapeHtml(curComment)}"
                placeholder="选填批注…"
              />
              <div class="line-note-btns">
                <button type="button" class="btn-ghost btn-xs line-note-done">收起</button>
                <button type="button" class="btn-ghost btn-xs line-note-clear">清除</button>
              </div>
            </div>
          </div>
        `;
      } else if (hasNote) {
        const prefTxt = formatLinePrefLabel(note.preference);
        const cmtTxt = (note.comment || '').trim();
        bottomBarHtml = `
          <div class="line-note-saved ${canAnnotate ? 'clickable' : ''}" data-saved-idx="${i}" title="${
            canAnnotate ? '点击修改此段批注' : ''
          }">
            <span class="saved-tag-head">第 ${i + 1} 段批注</span>
            ${prefTxt ? `<span class="saved-pref-pill pref-${escapeHtml(note.preference)}">${escapeHtml(prefTxt)}</span>` : ''}
            ${cmtTxt ? `<span class="saved-cmt-text">${escapeHtml(cmtTxt)}</span>` : ''}
          </div>
        `;
      }

      rowsHtml.push(`
        <div class="para-row ${showPeek ? 'peek-open' : ''} ${hasNote ? 'row-has-note' : ''}" data-row-idx="${i}">
          <div class="cell-num">
            <span class="num-left-wrap">
              <span class="num-idx">${i + 1}</span>
              ${peekBtnHtml}
            </span>
            ${noteTriggerHtml}
          </div>
          <div class="cell-ja">${escapeHtml(ja)}</div>
          <div class="cell-a reading-text">${htmlA}${peekHtml}</div>
          <div class="cell-b reading-text">${htmlB}</div>
          ${bottomBarHtml}
        </div>
      `);
    }

    container.innerHTML = rowsHtml.join('');

    // Wire peek triggers
    container.querySelectorAll('.peek-ja-trigger').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const idx = parseInt(btn.dataset.peekIdx, 10);
        if (state.peekJaRows.has(idx)) state.peekJaRows.delete(idx);
        else state.peekJaRows.add(idx);
        renderMatchParagraphs();
      });
    });

    // Wire line note open triggers & saved chips
    container.querySelectorAll('.line-note-trigger').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.editingLineIdx = parseInt(btn.dataset.noteIdx, 10);
        renderMatchParagraphs();
      });
    });

    container.querySelectorAll('.line-note-saved.clickable').forEach((bar) => {
      bar.addEventListener('click', () => {
        state.editingLineIdx = parseInt(bar.dataset.savedIdx, 10);
        renderMatchParagraphs();
      });
    });

    // Wire active inline editor without re-rendering on keystrokes (preserves IME!)
    const activeEditor = container.querySelector('.line-note-editor');
    if (activeEditor) {
      const idx = parseInt(activeEditor.dataset.editorIdx, 10);
      const inputEl = activeEditor.querySelector('.line-note-input');
      const ensureEntry = () => {
        if (!state.lineNotes.has(idx)) {
          state.lineNotes.set(idx, { preference: null, comment: '' });
        }
        return state.lineNotes.get(idx);
      };

      inputEl.addEventListener('input', () => {
        const entry = ensureEntry();
        entry.comment = inputEl.value;
        updateLineNoteCountHint();
      });

      inputEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          state.editingLineIdx = null;
          renderMatchParagraphs();
        } else if (ev.key === 'Escape') {
          state.editingLineIdx = null;
          renderMatchParagraphs();
        }
      });

      activeEditor.querySelectorAll('.line-pref-btn').forEach((pBtn) => {
        pBtn.addEventListener('click', () => {
          const entry = ensureEntry();
          const pVal = pBtn.dataset.pref;
          entry.preference = entry.preference === pVal ? null : pVal;
          updateLineNoteCountHint();
          renderMatchParagraphs();
        });
      });

      activeEditor.querySelector('.line-note-done').addEventListener('click', () => {
        state.editingLineIdx = null;
        renderMatchParagraphs();
      });

      activeEditor.querySelector('.line-note-clear').addEventListener('click', () => {
        state.lineNotes.delete(idx);
        state.editingLineIdx = null;
        updateLineNoteCountHint();
        renderMatchParagraphs();
      });
    }
  }

  async function submitVote(outcome) {
    if (!state.currentMatch || state.votedReveal || state.votingBusy) return;
    state.votingBusy = true;

    const selectedTags = Array.from(document.querySelectorAll('#quickReasonTags .tag-chip.selected')).map(
      (el) => el.dataset.tag
    );
    const freeText = document.getElementById('voteReasonInput').value.trim();
    const combinedReason = [...selectedTags, freeText].filter(Boolean).join('；');
    const lineComments = getActiveLineCommentsArray();
    const duration = Math.max(0, Date.now() - state.matchLoadedAt);

    try {
      const res = await apiFetch('/api/match/vote', {
        method: 'POST',
        body: JSON.stringify({
          assignment_id: state.currentMatch.assignment_id,
          outcome,
          reason: combinedReason || null,
          line_comments: lineComments.length > 0 ? lineComments : undefined,
          read_duration_ms: duration,
        }),
      });

      state.votedReveal = res.reveal;
      state.editingLineIdx = null;
      state.sessionCount += 1;
      sessionStorage.setItem(STORAGE_KEYS.sessionCount, String(state.sessionCount));
      if (state.annotator) {
        state.annotator.votes_count = (state.annotator.votes_count || 0) + 1;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
      }
      renderAnnotatorUI();
      renderMatchParagraphs();
      renderVoteReveal(outcome, res.reveal);
    } catch (err) {
      showToast(err.message);
    } finally {
      state.votingBusy = false;
    }
  }

  function describeParticipantMeta(p) {
    if (!p) return '';
    const scoreTxt = (p.matches_count ?? 1) > 0 ? `当前评分 ${p.elo_rating}` : '首场定级中';
    if (p.model_tier === 'fan') {
      return `个人译者 · ${scoreTxt}`;
    }
    if (p.kind === 'tw_translator') {
      return `台版官翻 · ${scoreTxt}`;
    }
    if (p.model_tier === 'local') {
      return `本地专模 · ${scoreTxt}`;
    }
    const sub = p.source === 'community' && p.submitter_name ? ` · @${p.submitter_name} 提交` : '';
    return `${p.source === 'community' ? '社区模型' : '旗舰 AI'}${sub} · ${scoreTxt}`;
  }

  function renderVoteReveal(outcome, reveal) {
    document.getElementById('voteFormArea').classList.add('hidden');
    const revArea = document.getElementById('voteRevealArea');
    revArea.classList.remove('hidden');

    const left = reveal?.left;
    const right = reveal?.right;

    document.getElementById('revealNameLeft').textContent = left?.display_name || '未知';
    document.getElementById('revealMetaLeft').textContent = describeParticipantMeta(left);
    document.getElementById('revealNameRight').textContent = right?.display_name || '未知';
    document.getElementById('revealMetaRight').textContent = describeParticipantMeta(right);

    const cardL = document.getElementById('revealCardLeft');
    const cardR = document.getElementById('revealCardRight');
    cardL.classList.toggle('winner', outcome === 'left');
    cardR.classList.toggle('winner', outcome === 'right');

    const centerLbl = document.getElementById('revealOutcomeLabel');
    centerLbl.classList.remove('is-revoked');
    centerLbl.textContent =
      outcome === 'left' ? '你选择了：译文 A 更好' : outcome === 'right' ? '你选择了：译文 B 更好' : '你选择了：两者差不多';

    const btnRevoke = document.getElementById('btnRevokeVote');
    if (btnRevoke) {
      btnRevoke.disabled = false;
      btnRevoke.textContent = '作废此票';
    }

    const badgeA = document.getElementById('revealBadgeA');
    const badgeB = document.getElementById('revealBadgeB');
    badgeA.textContent = left?.display_name || '';
    badgeB.textContent = right?.display_name || '';
    badgeA.classList.remove('hidden');
    badgeB.classList.remove('hidden');

    // Also show exact volume title now that identity is revealed
    if (state.currentMatch?.passage?.volume_label) {
      document.getElementById('psgBookTitle').textContent = `《${state.currentMatch.passage.volume_label}》`;
    }
  }

  async function revokeCurrentVote() {
    if (!state.currentMatch || !state.votedReveal || state.voteRevoked || state.revokingBusy) return;
    const btnRevoke = document.getElementById('btnRevokeVote');
    state.revokingBusy = true;
    if (btnRevoke) btnRevoke.disabled = true;

    try {
      const res = await apiFetch('/api/match/revoke', {
        method: 'POST',
        body: JSON.stringify({ assignment_id: state.currentMatch.assignment_id }),
      });

      state.voteRevoked = true;
      if (!res.already_revoked) {
        state.sessionCount = Math.max(0, state.sessionCount - 1);
        sessionStorage.setItem(STORAGE_KEYS.sessionCount, String(state.sessionCount));
        if (state.annotator) {
          state.annotator.votes_count = Math.max(0, (state.annotator.votes_count || 1) - 1);
          localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
        }
      }
      renderAnnotatorUI();

      document.getElementById('revealCardLeft').classList.remove('winner');
      document.getElementById('revealCardRight').classList.remove('winner');
      const centerLbl = document.getElementById('revealOutcomeLabel');
      centerLbl.textContent = '已作废此票（不计入统计）';
      centerLbl.classList.add('is-revoked');
      if (btnRevoke) {
        btnRevoke.textContent = '已作废';
        btnRevoke.disabled = true;
      }
      showToast('已作废并删除此票');
    } catch (err) {
      if (btnRevoke) btnRevoke.disabled = false;
      showToast(err.message);
    } finally {
      state.revokingBusy = false;
    }
  }

  // --- Session Summary Modal ---
  async function showSessionSummary() {
    if (state.sessionCount === 0) {
      showToast('本轮尚未提交评判');
      return;
    }
    try {
      const data = await apiFetch(`/api/session/summary?session_id=${encodeURIComponent(state.sessionId)}`);
      const box = document.getElementById('sessionSummaryBody');
      const tv = data.tw_vs_ai || { total: 0, tw_wins: 0, ai_wins: 0, ties: 0 };
      const tvLocal = data.tw_vs_local || { total: 0, tw_wins: 0, local_wins: 0, ties: 0 };

      const summaryParts = [`本轮共盲评 <strong>${data.total_questions}</strong> 题。`];
      if (tv.total > 0) {
        summaryParts.push(
          `在 <strong>${tv.total}</strong> 场「台版官翻 vs 旗舰 AI」对决中：<strong>台版更好 ${tv.tw_wins} 次</strong>、<strong>旗舰 AI 更好 ${tv.ai_wins} 次</strong>、<strong>差不多 ${tv.ties} 次</strong>。`
        );
      }
      if (tvLocal.total > 0) {
        summaryParts.push(
          `在 <strong>${tvLocal.total}</strong> 场「台版官翻 vs 本地专模」对决中：<strong>台版更好 ${tvLocal.tw_wins} 次</strong>、<strong>本地专模更好 ${tvLocal.local_wins} 次</strong>、<strong>差不多 ${tvLocal.ties} 次</strong>。`
        );
      }
      const tvHtml = `<div class="context-box" style="margin-bottom:14px">${summaryParts.join(' ')}</div>`;

      const formatKindLabel = (r) => {
        if (r.model_tier === 'fan') return '个人译者';
        if (r.kind === 'tw_translator') return '台版译者';
        if (r.model_tier === 'local') return '本地专模';
        if (r.model_tier === 'community') return '社区模型';
        return '旗舰 AI';
      };

      const rowsHtml = (data.participant_breakdown || [])
        .map(
          (r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><strong>${escapeHtml(r.display_name)}</strong></td>
            <td>${formatKindLabel(r)}</td>
            <td>${r.wins} 胜 / ${r.ties} 平 / ${r.losses} 负（共 ${r.matches} 场）</td>
            <td><strong>${r.win_rate.toFixed(1)}%</strong></td>
          </tr>
        `
        )
        .join('');

      const histHtml = (data.history || [])
        .map((h) => {
          const resTxt =
            h.outcome === 'left'
              ? `选 A（${escapeHtml(h.left_name)}）`
              : h.outcome === 'right'
                ? `选 B（${escapeHtml(h.right_name)}）`
                : '差不多';
          const lcArr = Array.isArray(h.line_comments) ? h.line_comments : [];
          const lcSummary =
            lcArr.length > 0
              ? lcArr
                  .map((lc) => {
                    const pTag =
                      lc.preference === 'left'
                        ? '[A好]'
                        : lc.preference === 'right'
                          ? '[B好]'
                          : lc.preference === 'both_bad'
                            ? '[都有问题]'
                            : '';
                    return `第${lc.line_index + 1}段${pTag}${lc.comment ? '：' + lc.comment : ''}`;
                  })
                  .join('；')
              : '';
          const fullNote = [h.reason, lcSummary].filter(Boolean).join(' ｜ ');
          return `
            <tr>
              <td>#${h.index} (${escapeHtml(h.passage_id)})</td>
              <td>${escapeHtml(h.volume_label)}</td>
              <td>${escapeHtml(h.left_name)}</td>
              <td>${escapeHtml(h.right_name)}</td>
              <td><strong>${resTxt}</strong></td>
              <td>${escapeHtml(fullNote || '—')}</td>
            </tr>
          `;
        })
        .join('');

      box.innerHTML = `
        ${tvHtml}
        <h4 style="margin:12px 0 8px">你在本轮对各参评对象的偏好统计</h4>
        <div class="table-card" style="margin-bottom:16px">
          <table class="lb-table">
            <thead>
              <tr><th>#</th><th>对象</th><th>类别</th><th>本轮战绩</th><th>本轮得分率</th></tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        <h4 style="margin:12px 0 8px">本轮逐题揭晓明细</h4>
        <div class="table-card">
          <table class="lb-table">
            <thead>
              <tr><th>题序</th><th>出处书卷</th><th>译文 A</th><th>译文 B</th><th>你的评判</th><th>评判理由</th></tr>
            </thead>
            <tbody>${histHtml}</tbody>
          </table>
        </div>
      `;
      openModal('modalSessionSummary');
    } catch (err) {
      showToast(err.message);
    }
  }

  function resetNewSession() {
    state.sessionId = randomSessionId();
    state.sessionCount = 0;
    sessionStorage.setItem(STORAGE_KEYS.sessionCount, '0');
    renderAnnotatorUI();
    closeModal('modalSessionSummary');
    loadNextMatch();
  }

  // --- Leaderboard Rendering ---
  async function loadLeaderboard() {
    try {
      const data = await apiFetch('/api/leaderboard');
      state.lbData = data;
      renderLeaderboard();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderLeaderboard() {
    const data = state.lbData;
    if (!data) return;

    document.getElementById('lbStatVotes').textContent = String(data.stats?.total_votes ?? 0);
    document.getElementById('lbStatUsers').textContent = String(data.stats?.total_annotators ?? 0);
    document.getElementById('lbStatPassages').textContent = String(data.stats?.total_passages ?? 50);
    if (data.stats?.hf_dataset_repo) {
      document.getElementById('lbHfLink').href = `https://huggingface.co/datasets/${data.stats.hf_dataset_repo}`;
    }

    // Category summary cards
    const catGrid = document.getElementById('categorySummaryGrid');
    catGrid.innerHTML = (data.category_summaries || [])
      .map((c) => {
        const isUnrated = c.unrated || c.matches === 0;
        const eloHtml = isUnrated
          ? `<div class="cat-card-elo muted-elo">待定级</div>`
          : `<div class="cat-card-elo">${c.elo.toFixed(1)}</div>`;
        const subHtml = isUnrated
          ? `<div class="cat-card-sub">${escapeHtml(c.hint || '暂无跨阵营盲评对局')}（暂无对局）</div>`
          : `<div class="cat-card-sub">跨阵营对局 ${c.matches} 场（${c.wins}胜/${c.ties}平/${c.losses}负 · 得分率 ${(c.winRate * 100).toFixed(1)}%）</div>`;
        return `
        <div class="cat-card">
          <div class="cat-card-title">${escapeHtml(c.label)}</div>
          ${eloHtml}
          ${subHtml}
        </div>
      `;
      })
      .join('');

    // Filter participants
    let list = data.participants || [];
    if (state.lbFilter === 'flagship') {
      list = list.filter((p) => p.kind === 'model' && p.model_tier !== 'local');
    } else if (state.lbFilter === 'local') {
      list = list.filter((p) => p.kind === 'model' && p.model_tier === 'local');
    } else if (state.lbFilter === 'tw_translator') {
      list = list.filter((p) => p.kind === 'tw_translator' && p.model_tier !== 'fan');
    } else if (state.lbFilter === 'fan') {
      list = list.filter((p) => p.model_tier === 'fan');
    }

    const tbody = document.getElementById('lbTableBody');
    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:24px;color:var(--ink-muted)">该类别下暂无参评对象</td></tr>`;
      renderHeadToHead(data.participants || [], data.head_to_head || []);
      return;
    }

    tbody.innerHTML = list
      .map((p, i) => {
        const winRate =
          p.matches_count > 0
            ? (((p.wins_count + 0.5 * p.ties_count) / p.matches_count) * 100).toFixed(1) + '%'
            : '—';
        let kindHtml = '';
        let nameHtml = `<strong>${escapeHtml(p.display_name)}</strong>`;

        if (p.kind === 'model') {
          if (p.model_tier === 'local') {
            kindHtml = `<span class="kind-pill kind-local">本地专模</span>`;
          } else if (p.source === 'community') {
            kindHtml = `<span class="kind-pill kind-model">社区模型</span>`;
          } else {
            kindHtml = `<span class="kind-pill kind-model">旗舰 AI</span>`;
          }
          nameHtml = `<strong>${escapeHtml(p.model_name || p.display_name)}</strong><span class="effort-tag">${escapeHtml(
            p.reasoning_effort || 'default'
          )}</span>`;
          if (p.source === 'community' && p.submitter_name) {
            nameHtml += `<span class="provisional-tag">@${escapeHtml(p.submitter_name)}</span>`;
          }
          if (p.in_default_pool === false) {
            nameHtml += `<span class="provisional-tag">[仅自选]</span>`;
          }
        } else if (p.model_tier === 'fan') {
          kindHtml = `<span class="kind-pill kind-fan">个人译者</span>`;
          if (p.in_default_pool === false) {
            nameHtml += `<span class="provisional-tag">[仅自选]</span>`;
          }
        } else {
          kindHtml = `<span class="kind-pill kind-tw-rec">台版译者</span>`;
        }

        if (p.matches_count > 0 && p.provisional) {
          nameHtml += `<span class="provisional-tag">[定级中]</span>`;
        }

        const eloCell =
          p.matches_count > 0
            ? `<span class="elo-num">${p.elo_rating.toFixed(1)}</span><span class="ci-span">[${p.elo_ci_low.toFixed(0)}, ${p.elo_ci_high.toFixed(0)}]</span>`
            : `<span class="ci-span">待定级（暂无对局）</span>`;

        return `
          <tr>
            <td><strong>#${i + 1}</strong></td>
            <td>${nameHtml}</td>
            <td>${kindHtml}</td>
            <td>${eloCell}</td>
            <td>${p.wins_count} / ${p.ties_count} / ${p.losses_count}</td>
            <td>${winRate}</td>
            <td>${p.passage_count} / ${data.stats?.total_passages ?? 50}</td>
          </tr>
        `;
      })
      .join('');

    renderHeadToHead(data.participants || [], data.head_to_head || []);
  }

  function renderHeadToHead(participants, h2hCells) {
    const box = document.getElementById('h2hContainer');
    const top = participants.slice(0, 10);
    if (top.length < 2 || h2hCells.length === 0) {
      box.innerHTML = '<div style="padding:20px;color:var(--ink-muted);text-align:center">积累盲评票数后将自动显示两两交手胜率矩阵。</div>';
      return;
    }

    const cellLookup = new Map();
    for (const c of h2hCells) {
      cellLookup.set(`${c.a}::${c.b}`, { wins: c.winsA, losses: c.winsB, ties: c.ties, total: c.total });
      cellLookup.set(`${c.b}::${c.a}`, { wins: c.winsB, losses: c.winsA, ties: c.ties, total: c.total });
    }

    const headerCols = top.map((p) => `<th>${escapeHtml(p.display_name.slice(0, 12))}</th>`).join('');
    const bodyRows = top
      .map((rowP) => {
        const cols = top
          .map((colP) => {
            if (rowP.id === colP.id) return '<td style="background:var(--surface-alt);color:var(--ink-muted)">—</td>';
            const rec = cellLookup.get(`${rowP.id}::${colP.id}`);
            if (!rec || rec.total === 0) return '<td style="color:var(--ink-muted)">·</td>';
            const rate = Math.round(((rec.wins + 0.5 * rec.ties) / rec.total) * 100);
            return `<td title="${rec.wins}胜 ${rec.ties}平 ${rec.losses}负（共${rec.total}场）"><strong>${rate}%</strong> <span style="color:var(--ink-muted);font-size:11px">(${rec.total})</span></td>`;
          })
          .join('');
        return `<tr><th style="text-align:left">${escapeHtml(rowP.display_name)}</th>${cols}</tr>`;
      })
      .join('');

    box.innerHTML = `<table class="h2h-table"><thead><tr><th>行 \\ 列</th>${headerCols}</tr></thead><tbody>${bodyRows}</tbody></table>`;
  }

  // --- Parallel Corpus Book Suggestions / Wishlist ---
  function switchTab(tabName) {
    state.tab = tabName;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    if (tabName === 'leaderboard') loadLeaderboard();
    if (tabName === 'books') loadCorpusCatalog();
    if (tabName === 'admin' && state.adminToken) loadAdminOverview();
  }

  function jumpToBookSuggestions(prefillQuery = '') {
    document.getElementById('bookFilterDrawer')?.classList.add('hidden');
    if (prefillQuery) {
      state.corpusQuery = prefillQuery;
      state.corpusFilter = 'all';
      const inp = document.getElementById('corpusSearchInput');
      if (inp) inp.value = prefillQuery;
      document.querySelectorAll('[data-corpus-filter]').forEach((b) => {
        b.classList.toggle('active', b.dataset.corpusFilter === 'all');
      });
    }
    state.corpusVisibleCount = state.corpusPageSize;
    switchTab('books');
    if (state.corpusLoaded) {
      renderCorpusTab();
    }
  }

  function playArenaBook(seriesJa) {
    if (!seriesJa) return;
    state.selectedBooks = [seriesJa];
    state.draftSelectedBooks = new Set([seriesJa]);
    localStorage.setItem(STORAGE_KEYS.selectedBooks, JSON.stringify(state.selectedBooks));
    renderArenaBookFilter();
    renderFilterSummaryBanner();
    switchTab('arena');
    loadNextMatch();
  }

  async function loadCorpusCatalog(force = false) {
    if (state.corpusLoaded && !force) {
      renderCorpusTab();
      return;
    }
    try {
      const data = await apiFetch('/api/books/catalog');
      state.corpusBooks = data.books || [];
      state.corpusLoaded = true;
      renderCorpusTab();
    } catch (err) {
      const meta = document.getElementById('corpusResultMeta');
      if (meta) meta.textContent = `加载书目失败：${err.message}`;
    }
  }

  function formatBookMetaLineHtml(b, verboseTranslator = false) {
    const bwHref = safeExternalUrl(b.bookwalker_url);
    const bwLinkHtml = bwHref
      ? `<a class="bw-link" href="${bwHref}" target="_blank" rel="noopener noreferrer">BookWalker ↗</a>`
      : '';
    if (b.source === 'custom') {
      return bwLinkHtml || '书单外提名';
    }
    const transPart = b.translators_text
      ? verboseTranslator
        ? ` · 台版译者：${escapeHtml(b.translators_text)}`
        : ` · ${escapeHtml(b.translators_text)}`
      : '';
    return `平行语料 ${b.vol_count} 卷${transPart}${bwLinkHtml ? ` · ${bwLinkHtml}` : ''}`;
  }

  function openCustomBookForm(prefillTitle = '') {
    const form = document.getElementById('customBookForm');
    if (!form) return;
    form.classList.remove('hidden');
    const jaInput = document.getElementById('inputCustomBookJa');
    const urlInput = document.getElementById('inputCustomBookUrl');
    if (prefillTitle && jaInput && !jaInput.value.trim()) {
      jaInput.value = prefillTitle;
    }
    if (jaInput && !jaInput.value.trim()) {
      jaInput.focus();
    } else if (urlInput) {
      urlInput.focus();
    }
  }

  function renderCorpusTab() {
    const books = state.corpusBooks || [];
    const votedBooks = books
      .filter((b) => b.votes_count > 0)
      .sort((a, b) => b.votes_count - a.votes_count || b.vol_count - a.vol_count);

    document.getElementById('bookStatCorpusTotal').textContent = String(
      books.filter((b) => b.source !== 'custom').length
    );
    document.getElementById('bookStatInArena').textContent = String(books.filter((b) => b.arena_count > 0).length);
    document.getElementById('bookStatVotedSeries').textContent = String(votedBooks.length);

    // 1. Render Top Wishlist Board
    const wishCard = document.getElementById('bookWishlistCard');
    const wishGrid = document.getElementById('bookWishlistGrid');
    if (votedBooks.length === 0) {
      wishCard.classList.add('hidden');
      wishGrid.innerHTML = '';
    } else {
      wishCard.classList.remove('hidden');
      wishGrid.innerHTML = votedBooks
        .slice(0, 12)
        .map((b, idx) => {
          const notePreview =
            b.notes && b.notes.length > 0
              ? `<div class="corpus-note-chip" style="margin-top:4px">💬 ${escapeHtml(b.notes[0].note)}</div>`
              : '';
          return `
            <div class="wishlist-rank-item">
              <div style="display:flex;gap:8px;align-items:flex-start;min-width:0;flex:1">
                <span class="wishlist-rank-num">#${idx + 1}</span>
                <div style="min-width:0;flex:1">
                  <div class="corpus-title-row">
                    <span class="corpus-title-zh">${escapeHtml(b.title_zh)}</span>
                    ${b.source === 'custom' ? `<span class="corpus-badge-custom">书单外</span>` : ''}
                    ${b.arena_count > 0 ? `<span class="corpus-badge-arena">已在题库 ${b.arena_count} 题</span>` : ''}
                  </div>
                  <div class="corpus-meta-line">${formatBookMetaLineHtml(b, false)}</div>
                  ${notePreview}
                </div>
              </div>
              <button type="button" class="upvote-btn ${b.my_voted ? 'voted' : ''}" data-upvote-series="${escapeHtml(b.series_ja)}">
                <span>${b.my_voted ? '✓ 已提名' : '▲ 想测'}</span>
                <span>${b.votes_count}</span>
              </button>
            </div>
          `;
        })
        .join('');

      wishGrid.querySelectorAll('[data-upvote-series]').forEach((btn) => {
        btn.addEventListener('click', () => toggleBookUpvote(btn.dataset.upvoteSeries));
      });
    }

    // 2. Filter & Sort Main Corpus List
    let list = books.filter((b) => {
      if (state.corpusFilter === 'unadded' && b.arena_count > 0) return false;
      if (state.corpusFilter === 'custom' && b.source !== 'custom') return false;
      if (state.corpusFilter === 'in_arena' && b.arena_count === 0) return false;
      if (state.corpusFilter === 'mine' && !b.my_voted) return false;
      return matchesBookQuery(b, state.corpusQuery);
    });

    if (state.corpusSort === 'vols') {
      list = list.slice().sort((a, b) => b.vol_count - a.vol_count || b.votes_count - a.votes_count || a.title_zh.localeCompare(b.title_zh, 'zh-CN'));
    } else if (state.corpusSort === 'title') {
      list = list.slice().sort((a, b) => a.title_zh.localeCompare(b.title_zh, 'zh-CN'));
    } else {
      list = list.slice().sort((a, b) => b.votes_count - a.votes_count || b.vol_count - a.vol_count || a.title_zh.localeCompare(b.title_zh, 'zh-CN'));
    }

    const metaEl = document.getElementById('corpusResultMeta');
    const mineCount = books.filter((b) => b.my_voted).length;
    metaEl.textContent = `共 ${list.length} 部` + (mineCount > 0 ? ` · 已提名 ${mineCount} 部` : '');

    const slice = list.slice(0, state.corpusVisibleCount);
    const listBox = document.getElementById('corpusBookList');

    if (slice.length === 0) {
      listBox.innerHTML = `
        <div class="empty-hint" style="grid-column:1/-1">
          <div>无匹配书目</div>
          <div style="margin-top:8px">
            <button type="button" id="btnEmptyOpenCustomBook" class="btn-outline btn-xs link-accent-btn">
              + 提名书单外新书
            </button>
          </div>
        </div>
      `;
      document.getElementById('btnEmptyOpenCustomBook')?.addEventListener('click', () => {
        openCustomBookForm(state.corpusQuery.trim());
      });
    } else {
      listBox.innerHTML = slice
        .map((b) => {
          const showJa = b.series_ja && b.series_ja !== b.title_zh;
          const otherNotes = (b.notes || [])
            .filter((n) => n.note && n.note !== b.my_note)
            .slice(0, 2)
            .map(
              (n) =>
                `<div class="corpus-note-chip">💬 ${n.nickname ? escapeHtml(n.nickname) + '：' : ''}${escapeHtml(n.note)}</div>`
            )
            .join('');

          const noteEditorHtml = b.my_voted
            ? `
              <div class="corpus-note-editor">
                <input
                  type="text"
                  class="book-note-input"
                  maxlength="200"
                  data-note-series="${escapeHtml(b.series_ja)}"
                  value="${escapeHtml(b.my_note || '')}"
                  placeholder="选填：推荐卷数或片段"
                />
                <button type="button" class="btn-secondary btn-xs btn-save-book-note" data-save-note-series="${escapeHtml(b.series_ja)}">
                  保存附言
                </button>
              </div>
            `
            : '';

          return `
            <div class="corpus-book-card ${b.my_voted ? 'is-voted' : ''}">
              <div class="corpus-card-main">
                <div class="corpus-card-info">
                  <div class="corpus-title-row">
                    <span class="corpus-title-zh">${escapeHtml(b.title_zh)}</span>
                    ${b.source === 'custom' ? `<span class="corpus-badge-custom">书单外</span>` : ''}
                    ${b.arena_count > 0 ? `<span class="corpus-badge-arena">已在题库 ${b.arena_count} 题</span>` : ''}
                  </div>
                  ${showJa ? `<div class="corpus-title-ja">${escapeHtml(b.series_ja)}</div>` : ''}
                  <div class="corpus-meta-line">
                    ${formatBookMetaLineHtml(b, true)}
                  </div>
                  ${otherNotes ? `<div class="corpus-notes-list">${otherNotes}</div>` : ''}
                </div>
                <div class="corpus-card-actions">
                  <button type="button" class="upvote-btn ${b.my_voted ? 'voted' : ''}" data-upvote-series="${escapeHtml(b.series_ja)}">
                    <span>${b.my_voted ? '✓ 已提名' : '▲ 想测'}</span>
                    ${b.votes_count > 0 ? `<span>${b.votes_count}</span>` : ''}
                  </button>
                  ${
                    b.arena_count > 0
                      ? `<button type="button" class="btn-ghost btn-xs" data-play-series="${escapeHtml(b.series_ja)}">直接测此书 →</button>`
                      : ''
                  }
                </div>
              </div>
              ${noteEditorHtml}
            </div>
          `;
        })
        .join('');

      listBox.querySelectorAll('[data-upvote-series]').forEach((btn) => {
        btn.addEventListener('click', () => toggleBookUpvote(btn.dataset.upvoteSeries));
      });
      listBox.querySelectorAll('[data-play-series]').forEach((btn) => {
        btn.addEventListener('click', () => playArenaBook(btn.dataset.playSeries));
      });
      listBox.querySelectorAll('[data-save-note-series]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const sJa = btn.dataset.saveNoteSeries;
          const inp = listBox.querySelector(`.book-note-input[data-note-series="${CSS.escape(sJa)}"]`);
          if (inp) saveBookSuggestionNote(sJa, inp.value.trim());
        });
      });
      listBox.querySelectorAll('.book-note-input').forEach((inp) => {
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            saveBookSuggestionNote(inp.dataset.noteSeries, inp.value.trim());
          }
        });
      });
    }

    const moreWrap = document.getElementById('corpusLoadMoreWrap');
    const moreBtn = document.getElementById('btnLoadMoreCorpus');
    if (list.length > state.corpusVisibleCount) {
      moreWrap.classList.remove('hidden');
      moreBtn.textContent = `加载更多书目（剩余 ${list.length - state.corpusVisibleCount} 部）`;
    } else {
      moreWrap.classList.add('hidden');
    }
  }

  async function toggleBookUpvote(seriesJa) {
    if (!seriesJa) return;
    try {
      const res = await apiFetch('/api/books/suggest', {
        method: 'POST',
        body: JSON.stringify({ series_ja: seriesJa, action: 'toggle' }),
      });
      if (res.removed_custom) {
        state.corpusBooks = state.corpusBooks.filter((b) => b.series_ja !== seriesJa);
      } else {
        const item = state.corpusBooks.find((b) => b.series_ja === seriesJa);
        if (item) {
          item.my_voted = res.voted;
          item.votes_count = res.votes_count;
          item.my_note = res.note || '';
        }
      }
      renderCorpusTab();
      showToast(res.voted ? '已提名' : '已取消提名');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function handleCustomBookSubmit(ev) {
    ev.preventDefault();
    const jaInput = document.getElementById('inputCustomBookJa');
    const urlInput = document.getElementById('inputCustomBookUrl');
    const btn = document.getElementById('btnSubmitCustomBook');
    const series_ja = jaInput.value.trim();
    const bookwalker_url = urlInput.value.trim();
    if (!series_ja || !bookwalker_url) return;

    btn.disabled = true;
    try {
      const res = await apiFetch('/api/books/custom', {
        method: 'POST',
        body: JSON.stringify({ series_ja, bookwalker_url }),
      });

      jaInput.value = '';
      urlInput.value = '';
      document.getElementById('customBookForm').classList.add('hidden');

      if (res.created) {
        state.corpusBooks.unshift({
          series_ja: res.series_ja,
          title_zh: res.title_zh,
          search_aliases: '',
          vol_count: 0,
          translators_text: '',
          source: 'custom',
          bookwalker_url: res.bookwalker_url,
          arena_count: 0,
          votes_count: res.votes_count,
          my_voted: true,
          my_note: '',
          notes: [],
        });
        if (state.corpusFilter === 'in_arena') {
          state.corpusFilter = 'unadded';
          document.querySelectorAll('[data-corpus-filter]').forEach((b) => {
            b.classList.toggle('active', b.dataset.corpusFilter === 'unadded');
          });
        }
        state.corpusQuery = '';
        document.getElementById('corpusSearchInput').value = '';
        renderCorpusTab();
        showToast('已提交书单外新书提名');
      } else {
        await loadCorpusCatalog(true);
        showToast('书单中已有该作，已直接为你计票');
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function saveBookSuggestionNote(seriesJa, noteText) {
    if (!seriesJa) return;
    try {
      const res = await apiFetch('/api/books/suggest', {
        method: 'POST',
        body: JSON.stringify({ series_ja: seriesJa, action: 'note', note: noteText }),
      });
      const item = state.corpusBooks.find((b) => b.series_ja === seriesJa);
      if (item) {
        item.my_voted = res.voted;
        item.votes_count = res.votes_count;
        item.my_note = res.note || '';
      }
      renderCorpusTab();
      showToast(noteText ? '已保存选段附言' : '已清空附言');
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- External Agent & Personal Translator Submission ---
  function switchSubmitMode(mode) {
    state.submitMode = mode === 'human' ? 'human' : 'agent';
    document.querySelectorAll('[data-submit-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.submitMode === state.submitMode);
    });
    document.getElementById('submitPanelAgent')?.classList.toggle('hidden', state.submitMode !== 'agent');
    document.getElementById('submitPanelHuman')?.classList.toggle('hidden', state.submitMode !== 'human');
    if (state.submitMode === 'human' && state.annotator?.nickname) {
      const nickInput = document.getElementById('hcNickname');
      if (nickInput && !nickInput.value.trim()) {
        nickInput.value = state.annotator.nickname;
      }
    }
  }

  function decodeSmartBytes(uint8, side) {
    if (uint8.length >= 3 && uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(uint8.subarray(3));
    }
    if (uint8.length >= 2 && uint8[0] === 0xff && uint8[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(uint8.subarray(2));
    }
    if (uint8.length >= 2 && uint8[0] === 0xfe && uint8[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(uint8.subarray(2));
    }
    const encodings =
      side === 'ja'
        ? ['utf-8', 'shift_jis', 'gb18030', 'big5']
        : ['utf-8', 'gb18030', 'big5', 'shift_jis'];
    for (const enc of encodings) {
      try {
        return new TextDecoder(enc, { fatal: true }).decode(uint8);
      } catch {
        // try next encoding
      }
    }
    return new TextDecoder('utf-8').decode(uint8);
  }

  function normalizeExtractedProse(raw) {
    return String(raw || '')
      .replace(/^\uFEFF/, '')
      .replace(/\0/g, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.replace(/[ \t\u3000]+$/g, '').trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function resolveZipRelativePath(baseDir, rawHref) {
    let clean = String(rawHref || '').split('#')[0].split('?')[0];
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // keep raw if malformed escape
    }
    clean = clean.replace(/\\/g, '/');
    const combined = clean.startsWith('/') ? clean.slice(1) : baseDir + clean;
    const parts = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  function xhtmlToPlainProse(xhtmlStr) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xhtmlStr, 'application/xhtml+xml');
    if (doc.querySelector('parsererror')) {
      doc = parser.parseFromString(xhtmlStr, 'text/html');
    }
    doc.querySelectorAll('head, script, style, svg, img, audio, video, nav, rt, rp').forEach((el) => el.remove());
    doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    const root = doc.body || doc.documentElement;
    if (!root) return '';
    root.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, blockquote, tr, section, article').forEach((el) => {
      el.appendChild(doc.createTextNode('\n'));
    });
    return normalizeExtractedProse(root.textContent || '');
  }

  async function inflateRawBytes(compSlice) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器版本过旧，不支持本地解析 EPUB，请改传 .txt 或升级浏览器');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compSlice).catch(() => {});
    writer.close().catch(() => {});

    const reader = ds.readable.getReader();
    const chunks = [];
    let totalLen = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
    } catch (err) {
      if (totalLen === 0) throw err;
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function extractPlainTextFromEpub(file, side) {
    if (file.size > 65 * 1024 * 1024) {
      throw new Error('EPUB 原文件超过 65MB，请分卷上传或先导出为 .txt');
    }
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    let eocdPos = -1;
    const minSearch = Math.max(0, bytes.length - 65558);
    for (let p = bytes.length - 22; p >= minSearch; p--) {
      if (view.getUint32(p, true) === 0x06054b50) {
        eocdPos = p;
        break;
      }
    }
    if (eocdPos < 0) {
      throw new Error('EPUB 文件损坏或不是有效的 ZIP 结构');
    }

    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const entriesByExact = new Map();
    const entriesByLower = new Map();
    const entryList = [];

    let ptr = cdOffset;
    const endPtr = Math.min(bytes.length, cdOffset + cdSize);
    while (ptr + 46 <= endPtr) {
      if (view.getUint32(ptr, true) !== 0x02014b50) break;
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localOffset = view.getUint32(ptr + 42, true);
      const name = new TextDecoder('utf-8')
        .decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen))
        .replace(/\\/g, '/');

      const entry = { name, method, compSize, localOffset };
      entriesByExact.set(name, entry);
      entriesByLower.set(name.toLowerCase(), entry);
      entryList.push(entry);
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    const getEntry = (p) => entriesByExact.get(p) || entriesByLower.get(String(p || '').toLowerCase()) || null;

    const readEntryText = async (entry) => {
      if (!entry || entry.localOffset + 30 > bytes.length) {
        throw new Error('EPUB 内部章节偏移无效');
      }
      if (view.getUint32(entry.localOffset, true) !== 0x04034b50) {
        throw new Error('EPUB 内部文件头损坏');
      }
      const lNameLen = view.getUint16(entry.localOffset + 26, true);
      const lExtraLen = view.getUint16(entry.localOffset + 28, true);
      const start = entry.localOffset + 30 + lNameLen + lExtraLen;
      const compSlice = bytes.subarray(start, start + entry.compSize);
      let rawBytes;
      if (entry.method === 0) {
        rawBytes = compSlice;
      } else if (entry.method === 8) {
        rawBytes = await inflateRawBytes(compSlice);
      } else {
        throw new Error(`EPUB 使用了不支持的压缩算法 (method=${entry.method})`);
      }
      return decodeSmartBytes(rawBytes, side);
    };

    let opfPath = '';
    const containerEntry = getEntry('META-INF/container.xml');
    if (containerEntry) {
      const containerXml = await readEntryText(containerEntry);
      const cDoc = new DOMParser().parseFromString(containerXml, 'application/xml');
      const rf = cDoc.querySelector('rootfile');
      if (rf) opfPath = rf.getAttribute('full-path') || '';
    }
    if (!opfPath) {
      const fallbackOpf = entryList.find((e) => e.name.toLowerCase().endsWith('.opf'));
      if (fallbackOpf) opfPath = fallbackOpf.name;
    }

    const chapterEntries = [];
    const opfEntry = opfPath ? getEntry(opfPath) : null;
    if (opfEntry) {
      const opfXml = await readEntryText(opfEntry);
      const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
      const baseDir = opfEntry.name.includes('/') ? opfEntry.name.slice(0, opfEntry.name.lastIndexOf('/') + 1) : '';
      const manifest = new Map();
      opfDoc.querySelectorAll('manifest > item, item').forEach((it) => {
        const id = it.getAttribute('id');
        const href = it.getAttribute('href');
        const mt = (it.getAttribute('media-type') || '').toLowerCase();
        const props = (it.getAttribute('properties') || '').toLowerCase();
        if (id && href) {
          manifest.set(id, { path: resolveZipRelativePath(baseDir, href), mt, props });
        }
      });

      opfDoc.querySelectorAll('spine > itemref, itemref').forEach((ref) => {
        const idref = ref.getAttribute('idref');
        const item = idref ? manifest.get(idref) : null;
        if (!item) return;
        if (item.props.includes('nav')) return;
        if (item.mt && !item.mt.includes('html') && !item.mt.includes('xml')) return;
        const found = getEntry(item.path);
        if (found) chapterEntries.push(found);
      });
    }

    if (chapterEntries.length === 0) {
      entryList
        .filter((e) => /\.(xhtml|html|htm)$/i.test(e.name) && !/(^|\/)(nav|toc|cover)\.(xhtml|html|htm)$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .forEach((e) => chapterEntries.push(e));
    }

    if (chapterEntries.length === 0) {
      throw new Error('EPUB 中未找到可提取的正文章节');
    }

    const chapterTexts = [];
    for (const chEntry of chapterEntries) {
      const rawHtml = await readEntryText(chEntry);
      const txt = xhtmlToPlainProse(rawHtml);
      if (txt) chapterTexts.push(txt);
    }

    return chapterTexts.join('\n\n');
  }

  async function extractNovelFile(file, side) {
    const lower = (file.name || '').toLowerCase();
    let text = '';
    if (lower.endsWith('.epub')) {
      text = await extractPlainTextFromEpub(file, side);
    } else if (lower.endsWith('.txt')) {
      if (file.size > 8 * 1024 * 1024) {
        throw new Error('TXT 文件超过 8MB，每次请仅上传单卷');
      }
      const buf = await file.arrayBuffer();
      text = normalizeExtractedProse(decodeSmartBytes(new Uint8Array(buf), side));
    } else {
      throw new Error('仅支持 .txt 或 .epub 文件');
    }

    const noWs = text.replace(/\s+/g, '');
    const charCount = noWs.length;
    const lineCount = text ? text.split('\n').filter((l) => l.trim().length > 0).length : 0;

    if (charCount < 2000) {
      throw new Error(`提取有效字数仅 ${charCount} 字（需不少于 2,000 字）`);
    }
    if (charCount > 450000) {
      throw new Error(`提取有效字数达 ${charCount.toLocaleString()} 字（单次上限 450,000 字，请仅传单卷）`);
    }

    const kanaCount = (noWs.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
    if (side === 'ja' && kanaCount / charCount < 0.08) {
      throw new Error('未检测到足够的日文假名，请检查是否传错文件或存在乱码');
    }
    if (side === 'zh') {
      const cjkCount = (noWs.match(/[\u4e00-\u9fff]/g) || []).length;
      if (cjkCount / charCount < 0.3) {
        throw new Error('中文汉字占比过低，请检查文件内容或编码');
      }
      if (kanaCount / charCount > 0.05) {
        throw new Error('检测到较多日文假名，请确认未把日文原档传到译文栏');
      }
    }

    return {
      filename: file.name,
      text,
      charCount,
      lineCount,
    };
  }

  function renderHumanContribPreview() {
    const ja = state.hcExtracted.ja;
    const zh = state.hcExtracted.zh;
    const placeholder = document.getElementById('hcPreviewPlaceholder');
    const box = document.getElementById('hcPreviewBox');
    if (!placeholder || !box) return;

    if (!ja && !zh) {
      placeholder.classList.remove('hidden');
      box.classList.add('hidden');
      return;
    }
    placeholder.classList.add('hidden');
    box.classList.remove('hidden');
    document.getElementById('hcPreviewJa').textContent = ja ? ja.text.slice(0, 600) : '（待选择日文原文文件）';
    document.getElementById('hcPreviewZh').textContent = zh ? zh.text.slice(0, 600) : '（待选择中文译文文件）';
  }

  async function handleContribFileChange(side, fileInput) {
    const statEl = document.getElementById(side === 'ja' ? 'hcStatJa' : 'hcStatZh');
    const file = fileInput.files && fileInput.files[0];
    state.hcExtracted[side] = null;
    statEl.classList.remove('is-error', 'is-ok');

    if (!file) {
      statEl.textContent = '未选择文件';
      renderHumanContribPreview();
      return;
    }

    state.hcParsing[side] = true;
    statEl.textContent = '正在本地提取纯文本…';
    try {
      const parsed = await extractNovelFile(file, side);
      state.hcExtracted[side] = parsed;
      statEl.classList.add('is-ok');
      statEl.textContent = `已提取 ${parsed.charCount.toLocaleString()} 字（${parsed.lineCount.toLocaleString()} 段）`;
    } catch (err) {
      statEl.classList.add('is-error');
      statEl.textContent = err.message;
      showToast(err.message);
    } finally {
      state.hcParsing[side] = false;
      renderHumanContribPreview();
    }
  }

  async function handleHumanContribSubmit(ev) {
    ev.preventDefault();
    if (state.hcParsing.ja || state.hcParsing.zh) {
      showToast('文件仍在解析中，请稍候');
      return;
    }
    const ja = state.hcExtracted.ja;
    const zh = state.hcExtracted.zh;
    if (!ja || !zh) {
      showToast('请先选择有效的日文原文与本人译文文件');
      return;
    }

    const ratio = zh.charCount / ja.charCount;
    if (ratio < 0.3 || ratio > 1.85) {
      showToast(`原文（${ja.charCount.toLocaleString()} 字）与译文（${zh.charCount.toLocaleString()} 字）篇幅比例不匹配，请确认范围一致`);
      return;
    }

    const translator_nickname = document.getElementById('hcNickname').value.trim();
    const series_ja = document.getElementById('hcSeriesJa').value.trim();
    const title_zh = document.getElementById('hcTitleZh').value.trim();
    const bookwalker_url = document.getElementById('hcSourceUrl').value.trim();
    const scope_note = document.getElementById('hcScopeNote').value.trim();
    const human_confirmed = document.getElementById('hcHumanConfirm').checked;

    const btn = document.getElementById('btnSubmitHumanContrib');
    btn.disabled = true;
    const origLabel = btn.textContent;
    btn.textContent = '正在上传纯文本…';

    try {
      const res = await apiFetch('/api/contribute/submit', {
        method: 'POST',
        body: JSON.stringify({
          translator_nickname,
          series_ja,
          title_zh,
          bookwalker_url,
          scope_note,
          human_confirmed,
          ja_filename: ja.filename,
          zh_filename: zh.filename,
          ja_text: ja.text,
          zh_text: zh.text,
        }),
      });

      localStorage.setItem(STORAGE_KEYS.lastContribToken, res.receipt_token);
      document.getElementById('hcLookupToken').value = res.receipt_token;
      document.getElementById('hcTokenCode').textContent = res.receipt_token;
      document.getElementById('hcReceiptResult').classList.remove('hidden');
      showToast('投递成功！已生成回执凭证');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  async function lookupHumanContribStatus() {
    const token = document.getElementById('hcLookupToken').value.trim();
    if (!token) {
      showToast('请输入 lna_contrib_ 开头的回执凭证');
      return;
    }
    const box = document.getElementById('hcStatusOutput');
    box.innerHTML = '正在查询…';
    try {
      const res = await apiFetch(`/api/contribute/status?token=${encodeURIComponent(token)}`);
      const statusMap = {
        pending_review: '待审核抽段',
        accepted: '已采纳入库',
        rejected: '暂未收录',
      };
      const bookTitle = res.title_zh ? `《${escapeHtml(res.title_zh)}》（${escapeHtml(res.series_ja)}）` : `《${escapeHtml(res.series_ja)}》`;
      box.innerHTML = `
        <div class="admin-sub-item">
          <div><strong>书目：</strong>${bookTitle} · <strong>译者：</strong>@${escapeHtml(res.translator_nickname)}</div>
          <div><strong>篇幅：</strong>原文 ${Number(res.ja_char_count).toLocaleString()} 字 / 译文 ${Number(res.zh_char_count).toLocaleString()} 字</div>
          <div><strong>状态：</strong>${escapeHtml(statusMap[res.status] || res.status)}</div>
          ${res.admin_note ? `<div><strong>审核备注：</strong>${escapeHtml(res.admin_note)}</div>` : ''}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  async function handleAgentRegister(ev) {
    ev.preventDefault();
    const submitter_nickname = document.getElementById('agNickname').value.trim();
    const model_name = document.getElementById('agModelName').value.trim();
    const reasoning_effort = document.getElementById('agEffort').value.trim();
    const notes = document.getElementById('agNotes').value.trim();

    try {
      const res = await apiFetch('/api/agent/register', {
        method: 'POST',
        body: JSON.stringify({ submitter_nickname, model_name, reasoning_effort, notes }),
      });

      localStorage.setItem(STORAGE_KEYS.lastSubToken, res.submission_token);
      document.getElementById('agLookupToken').value = res.submission_token;
      document.getElementById('agentPromptPlaceholder').classList.add('hidden');
      document.getElementById('agentPromptResult').classList.remove('hidden');
      document.getElementById('agTokenCode').textContent = res.submission_token;
      document.getElementById('agPromptTextarea').value = res.agent_prompt;
      document.getElementById('agGuidePreviewLink').href = res.guide_url;
      showToast('已生成专属 Agent 引导 Prompt');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function lookupAgentStatus() {
    const token = document.getElementById('agLookupToken').value.trim();
    if (!token) {
      showToast('请输入 lna_sub_ 开头的提交凭证');
      return;
    }
    const box = document.getElementById('agStatusOutput');
    box.innerHTML = '正在查询…';
    try {
      const res = await apiFetch(`/api/agent/status?token=${encodeURIComponent(token)}`);
      const statusMap = {
        in_progress: '进行中（等待提交有效译文）',
        pending_review: '待站长审核入池',
        approved: '已审核通过并入盲测池',
        rejected: '已驳回',
      };
      const itemsHtml = (res.items || [])
        .map((it) => {
          const badge = it.qc_passed ? '✅ 质检通过' : `❌ 质检未过：${(it.qc_report?.errors || []).join('；')}`;
          const warn =
            it.qc_report?.warnings?.length > 0 ? `（提示：${it.qc_report.warnings.join('；')}）` : '';
          return `<div style="padding:4px 0;border-bottom:1px solid var(--border)"><strong>${escapeHtml(
            it.passage_id
          )}</strong>：${escapeHtml(badge)}${escapeHtml(warn)}</div>`;
        })
        .join('');

      box.innerHTML = `
        <div class="admin-sub-item">
          <div><strong>模型：</strong>${escapeHtml(res.model_name)} (${escapeHtml(res.reasoning_effort)}) · <strong>提交者：</strong>@${escapeHtml(res.submitter_nickname)}</div>
          <div><strong>状态：</strong>${escapeHtml(statusMap[res.status] || res.status)} · <strong>进度：</strong>已提交 ${res.submitted_count} / ${res.total_passages} 题（质检通过 ${res.valid_count} 题）</div>
          ${res.admin_note ? `<div><strong>审核备注：</strong>${escapeHtml(res.admin_note)}</div>` : ''}
          ${itemsHtml ? `<div style="margin-top:8px;max-height:200px;overflow-y:auto">${itemsHtml}</div>` : ''}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  // --- Admin Panel ---
  async function loadAdminOverview() {
    const keyInput = document.getElementById('adminTokenInput').value.trim();
    if (keyInput) {
      state.adminToken = keyInput;
      sessionStorage.setItem(STORAGE_KEYS.adminToken, keyInput);
    }
    if (!state.adminToken) {
      showToast('请输入管理员密钥');
      return;
    }

    try {
      const data = await apiFetch('/api/admin/overview');
      document.getElementById('adminContent').classList.remove('hidden');

      const subBox = document.getElementById('adminSubmissionsList');
      const subs = data.submissions || [];
      if (subs.length === 0) {
        subBox.innerHTML = '<div class="empty-hint">暂无外部 Agent 提交记录</div>';
      } else {
        subBox.innerHTML = subs
          .map(
            (s) => `
            <div class="admin-sub-item">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <div>
                  <strong>${escapeHtml(s.model_name)} (${escapeHtml(s.reasoning_effort)})</strong>
                  <span style="color:var(--ink-secondary)"> · @${escapeHtml(s.submitter_nickname)}</span>
                </div>
                <span class="badge-mode ${s.status === 'pending_review' ? 'custom' : ''}">${escapeHtml(s.status)}</span>
              </div>
              <div style="margin-top:4px;color:var(--ink-secondary)">
                已提交 ${s.submitted_count} 题（质检通过 ${s.valid_count} 题） · 更新于 ${escapeHtml(s.updated_at.slice(0, 19).replace('T', ' '))}
              </div>
              <div style="margin-top:8px">
                <button type="button" class="btn-outline btn-xs admin-inspect-btn" data-sub-id="${escapeHtml(s.id)}">查看译文与审核</button>
              </div>
            </div>
          `
          )
          .join('');

        subBox.querySelectorAll('.admin-inspect-btn').forEach((btn) => {
          btn.addEventListener('click', () => inspectSubmission(btn.dataset.subId));
        });
      }

      const logBox = document.getElementById('adminSyncLogs');
      const logs = data.sync_logs || [];
      logBox.innerHTML =
        logs.length === 0
          ? '<div class="empty-hint">暂无同步记录</div>'
          : logs
              .map(
                (l) => `
                <div class="sync-log-item">
                  <div><strong>[${escapeHtml(l.status)}]</strong> 触发方式：${escapeHtml(l.trigger_source)} · 盲评票数：${l.votes_count} · 时间：${escapeHtml(l.created_at.slice(0, 19).replace('T', ' '))}</div>
                  ${l.commit_url ? `<div><a href="${escapeHtml(l.commit_url)}" target="_blank" rel="noopener">查看 HF Commit ↗</a></div>` : ''}
                  ${l.error_message ? `<div style="color:var(--danger)">${escapeHtml(l.error_message)}</div>` : ''}
                </div>
              `
              )
              .join('');

      const contribBox = document.getElementById('adminContributionsList');
      if (contribBox) {
        const cList = data.book_contributions || [];
        const statusLabel = {
          pending_review: '待审',
          accepted: '已采纳',
          rejected: '已驳回',
        };
        contribBox.innerHTML =
          cList.length === 0
            ? '<div class="empty-hint">暂无个人译者自荐投递记录</div>'
            : cList
                .map((c) => {
                  const titleTxt = c.title_zh
                    ? `《${escapeHtml(c.title_zh)}》 <span style="color:var(--ink-secondary);font-weight:400">（${escapeHtml(c.series_ja)}）</span>`
                    : `《${escapeHtml(c.series_ja)}》`;
                  const srcHref = safeExternalUrl(c.bookwalker_url);
                  const srcLink = srcHref
                    ? ` · <a class="bw-link" href="${srcHref}" target="_blank" rel="noopener noreferrer">来源链接 ↗</a>`
                    : '';
                  return `
                    <div class="admin-sub-item">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                        <div>
                          <strong>${titleTxt}</strong>
                          <span style="color:var(--ink-secondary)"> · 译者 @${escapeHtml(c.translator_nickname)}</span>
                        </div>
                        <div style="display:flex;gap:6px;align-items:center">
                          ${c.text_purged ? `<span class="provisional-tag">[正文已清理]</span>` : ''}
                          <span class="badge-mode ${c.status === 'pending_review' ? 'custom' : ''}">${escapeHtml(
                            statusLabel[c.status] || c.status
                          )}</span>
                        </div>
                      </div>
                      <div style="margin-top:4px;color:var(--ink-secondary)">
                        原文 ${Number(c.ja_char_count).toLocaleString()} 字（${escapeHtml(c.ja_filename)}） ·
                        译文 ${Number(c.zh_char_count).toLocaleString()} 字（${escapeHtml(c.zh_filename)}）${srcLink} ·
                        ${escapeHtml((c.updated_at || '').slice(0, 19).replace('T', ' '))}
                      </div>
                      ${c.scope_note ? `<div style="margin-top:4px;color:var(--ink)">说明：${escapeHtml(c.scope_note)}</div>` : ''}
                      ${c.admin_note ? `<div style="margin-top:4px;color:var(--ink-secondary)">备注：${escapeHtml(c.admin_note)}</div>` : ''}
                      <div style="margin-top:8px">
                        <button type="button" class="btn-outline btn-xs admin-inspect-contrib-btn" data-contrib-id="${escapeHtml(
                          c.id
                        )}">抽查与导出</button>
                      </div>
                    </div>
                  `;
                })
                .join('');

        contribBox.querySelectorAll('.admin-inspect-contrib-btn').forEach((btn) => {
          btn.addEventListener('click', () => inspectBookContribution(btn.dataset.contribId));
        });
      }

      const bookSugBox = document.getElementById('adminBookSuggestionsList');
      if (bookSugBox) {
        const bList = data.book_suggestions || [];
        bookSugBox.innerHTML =
          bList.length === 0
            ? '<div class="empty-hint">暂无读者书籍提名记录</div>'
            : bList
                .map((b, i) => {
                  const isCustom = b.source === 'custom';
                  const bwHref = safeExternalUrl(b.bookwalker_url);
                  const bwLink = bwHref
                    ? `<a class="bw-link" href="${bwHref}" target="_blank" rel="noopener noreferrer">BookWalker ↗</a>`
                    : '';
                  const metaTxt = isCustom
                    ? `书单外提名${bwLink ? ` · ${bwLink}` : ''}`
                    : `平行语料 ${b.vol_count} 卷 · 当前题库 ${b.arena_count} 题${
                        b.translators_text ? ` · 译者：${escapeHtml(b.translators_text)}` : ''
                      }${bwLink ? ` · ${bwLink}` : ''}`;
                  const titleTxt =
                    b.title_zh && b.title_zh !== b.series_ja
                      ? `《${escapeHtml(b.title_zh)}》 <span style="color:var(--ink-secondary);font-weight:400">（${escapeHtml(b.series_ja)}）</span>`
                      : `《${escapeHtml(b.series_ja)}》`;
                  return `
                  <div class="admin-sub-item">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <strong>#${i + 1} ${titleTxt}</strong>
                        ${isCustom ? `<span class="corpus-badge-custom">书单外</span>` : ''}
                      </div>
                      <div style="display:flex;align-items:center;gap:6px">
                        <span class="badge-mode custom">▲ ${b.votes_count} 票</span>
                        ${
                          isCustom
                            ? `<button type="button" class="btn-ghost btn-xs" style="color:var(--danger)" data-del-custom-series="${escapeHtml(b.series_ja)}">删除</button>`
                            : ''
                        }
                      </div>
                    </div>
                    <div style="margin-top:4px;color:var(--ink-secondary)">${metaTxt}</div>
                    ${b.notes_summary ? `<div style="margin-top:6px;color:var(--ink)">💬 ${escapeHtml(b.notes_summary)}</div>` : ''}
                  </div>
                `;
                })
                .join('');

        bookSugBox.querySelectorAll('[data-del-custom-series]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const sJa = btn.dataset.delCustomSeries;
            try {
              await apiFetch('/api/admin/custom-book/delete', {
                method: 'POST',
                body: JSON.stringify({ series_ja: sJa }),
              });
              showToast('已删除该书单外提名');
              state.corpusLoaded = false;
              loadAdminOverview();
            } catch (err) {
              showToast(err.message);
            }
          });
        });
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function downloadContributionText(contribId, side) {
    try {
      showToast(`正在导出 ${side.toUpperCase()} 纯文本…`);
      const res = await apiFetch(`/api/admin/contribution/${encodeURIComponent(contribId)}/text?side=${encodeURIComponent(side)}`);
      const blob = new Blob([res.text || ''], { type: 'text/plain;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = res.filename || `${contribId}_${side}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function inspectBookContribution(contribId) {
    const detailCard = document.getElementById('adminContributionDetail');
    detailCard.classList.remove('hidden');
    detailCard.innerHTML = '正在加载投递抽查片段…';

    try {
      const data = await apiFetch(`/api/admin/contribution/${encodeURIComponent(contribId)}`);
      const c = data.contribution;
      const samples = data.samples || [];

      const samplesHtml = samples
        .map(
          (s) => `
          <div class="admin-sub-item" style="margin-top:10px">
            <div style="font-weight:600;margin-bottom:6px">${escapeHtml(s.label)}</div>
            <div class="hc-preview-grid">
              <pre class="hc-preview-pre">${escapeHtml(s.ja)}</pre>
              <pre class="hc-preview-pre">${escapeHtml(s.zh)}</pre>
            </div>
          </div>
        `
        )
        .join('');

      detailCard.innerHTML = `
        <div class="card-hdr-flex" style="flex-wrap:wrap;gap:10px">
          <h3>投递审核：《${escapeHtml(c.title_zh || c.series_ja)}》 · @${escapeHtml(c.translator_nickname)}</h3>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <button type="button" id="btnDlContribJa" class="btn-outline btn-xs" ${c.text_purged ? 'disabled' : ''}>下载原文 ja.txt</button>
            <button type="button" id="btnDlContribZh" class="btn-outline btn-xs" ${c.text_purged ? 'disabled' : ''}>下载译文 zh.txt</button>
            <input type="text" id="adminContribNote" value="${escapeHtml(c.admin_note || '')}" placeholder="选填审核备注…" style="width:180px" />
            <button type="button" id="btnAcceptContrib" class="btn-primary btn-xs">标记采纳</button>
            <button type="button" id="btnRejectContrib" class="btn-outline btn-xs">驳回</button>
            <button type="button" id="btnPurgeContribText" class="btn-ghost btn-xs" ${c.text_purged ? 'disabled' : ''}>清理正文释放空间</button>
            <button type="button" id="btnDeleteContrib" class="btn-ghost btn-xs" style="color:var(--danger)">删除记录</button>
          </div>
        </div>
        ${c.scope_note ? `<p class="section-desc" style="margin-top:6px">投递说明：${escapeHtml(c.scope_note)}</p>` : ''}
        <div>${samplesHtml}</div>
      `;

      document.getElementById('btnDlContribJa')?.addEventListener('click', () => downloadContributionText(c.id, 'ja'));
      document.getElementById('btnDlContribZh')?.addEventListener('click', () => downloadContributionText(c.id, 'zh'));

      const runUpdate = async (action, msg) => {
        const admin_note = document.getElementById('adminContribNote').value.trim();
        try {
          await apiFetch('/api/admin/contribution/update', {
            method: 'POST',
            body: JSON.stringify({ id: c.id, action, admin_note }),
          });
          showToast(msg);
          if (action === 'delete') {
            detailCard.classList.add('hidden');
          } else {
            await inspectBookContribution(c.id);
          }
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById('btnAcceptContrib').addEventListener('click', () => runUpdate('accept', '已标记为采纳'));
      document.getElementById('btnRejectContrib').addEventListener('click', () => runUpdate('reject', '已标记为驳回'));
      document.getElementById('btnPurgeContribText').addEventListener('click', () =>
        runUpdate('purge_text', '已清理正文分片并释放空间')
      );
      document.getElementById('btnDeleteContrib').addEventListener('click', () => runUpdate('delete', '已删除该投递记录'));
    } catch (err) {
      detailCard.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  async function inspectSubmission(subId) {
    const detailCard = document.getElementById('adminSubmissionDetail');
    detailCard.classList.remove('hidden');
    detailCard.innerHTML = '正在加载提交译文详情…';

    try {
      const data = await apiFetch(`/api/admin/submission/${encodeURIComponent(subId)}`);
      const sub = data.submission;
      const items = data.items || [];

      const itemsPreview = items
        .map((it) => {
          const sampleRows = it.ja_paragraphs
            .slice(0, 6)
            .map(
              (ja, idx) => `
              <tr>
                <td style="width:33%">${escapeHtml(ja)}</td>
                <td style="width:33%">${escapeHtml(it.tw_paragraphs[idx] || '')}</td>
                <td style="width:34%">${escapeHtml(it.submitted_paragraphs[idx] || '')}</td>
              </tr>
            `
            )
            .join('');

          return `
            <div class="admin-sub-item" style="margin-top:12px">
              <label style="display:flex;align-items:center;gap:8px;font-weight:600">
                <input type="checkbox" class="admin-approve-chk" value="${escapeHtml(it.passage_id)}" ${it.qc_passed ? 'checked' : ''} />
                <span>${escapeHtml(it.passage_id)} · 《${escapeHtml(it.volume_label)}》</span>
                <span style="font-weight:400;color:${it.qc_passed ? 'var(--accent)' : 'var(--danger)'}">
                  ${it.qc_passed ? '自动质检通过' : '质检异常: ' + (it.qc_report?.errors || []).join('; ')}
                </span>
              </label>
              <div class="table-card" style="margin-top:8px">
                <table class="lb-table" style="white-space:normal">
                  <thead><tr><th>日文原文（前6段预览）</th><th>台版参考</th><th>待审模型译文</th></tr></thead>
                  <tbody>${sampleRows}</tbody>
                </table>
              </div>
            </div>
          `;
        })
        .join('');

      detailCard.innerHTML = `
        <div class="card-hdr-flex">
          <h3>审核详情：${escapeHtml(sub.model_name)} (${escapeHtml(sub.reasoning_effort)}) · @${escapeHtml(sub.submitter_nickname)}</h3>
          <div style="display:flex;gap:8px;align-items:center">
            <input type="text" id="adminReviewNote" placeholder="选填审核备注…" style="width:220px" />
            <button type="button" id="btnApproveSub" class="btn-primary btn-sm">通过勾选题目并入盲测池</button>
            <button type="button" id="btnRejectSub" class="btn-outline btn-sm" style="color:var(--danger)">驳回</button>
          </div>
        </div>
        ${sub.notes ? `<p class="section-desc" style="margin-top:6px">提交者说明：${escapeHtml(sub.notes)}</p>` : ''}
        <div>${itemsPreview || '<div class="empty-hint">该任务尚未上传任何题目译文</div>'}</div>
      `;

      document.getElementById('btnApproveSub').addEventListener('click', async () => {
        const checkedIds = Array.from(detailCard.querySelectorAll('.admin-approve-chk:checked')).map((c) => c.value);
        const admin_note = document.getElementById('adminReviewNote').value.trim();
        try {
          const res = await apiFetch('/api/admin/review', {
            method: 'POST',
            body: JSON.stringify({ submission_id: sub.id, action: 'approve', passage_ids: checkedIds, admin_note }),
          });
          showToast(`已通过审核（共入池 ${res.approved_passages} 题）`);
          await loadParticipants();
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('btnRejectSub').addEventListener('click', async () => {
        const admin_note = document.getElementById('adminReviewNote').value.trim();
        try {
          await apiFetch('/api/admin/review', {
            method: 'POST',
            body: JSON.stringify({ submission_id: sub.id, action: 'reject', admin_note }),
          });
          showToast('已驳回该提交');
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      detailCard.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  // --- Event Listeners Wiring ---
  function bindEvents() {
    // Top tabs
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Theme, Font, Size, Layout, Quote, Diff
    document.getElementById('btnThemeToggle').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      setTheme(cur === 'dark' ? 'paper' : 'dark');
    });

    document.getElementById('btnFontToggle').addEventListener('click', () => {
      const next = document.body.classList.contains('font-sans') ? 'serif' : 'sans';
      setFont(next);
    });

    document.querySelectorAll('[data-size]').forEach((btn) => {
      btn.addEventListener('click', () => setSize(btn.dataset.size));
    });

    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => setLayout(btn.dataset.layout));
    });

    document.getElementById('btnQuoteStyle').addEventListener('click', () => {
      state.quoteStyle = state.quoteStyle === 'corner' ? 'curly' : 'corner';
      localStorage.setItem(STORAGE_KEYS.quote, state.quoteStyle);
      updateQuoteBtnLabel();
      renderMatchParagraphs();
    });

    document.getElementById('btnDiffHighlight').addEventListener('click', (ev) => {
      state.diffEnabled = !state.diffEnabled;
      ev.currentTarget.classList.toggle('active', state.diffEnabled);
      ev.currentTarget.textContent = state.diffEnabled ? '差异标示：开' : '差异标示：关';
      renderMatchParagraphs();
    });

    // Filter Drawers (Participants & Books)
    document.getElementById('btnToggleFilter').addEventListener('click', () => {
      document.getElementById('bookFilterDrawer').classList.add('hidden');
      const drawer = document.getElementById('filterDrawer');
      const opening = drawer.classList.contains('hidden');
      if (opening) {
        state.draftSelectedIds = new Set(state.selectedIds);
        renderFilterCheckboxes();
      }
      drawer.classList.toggle('hidden');
      if (opening) {
        document.getElementById('participantSearchInput').focus();
      }
    });

    document.getElementById('participantSearchInput').addEventListener('input', (ev) => {
      state.participantQuery = ev.target.value;
      renderFilterCheckboxes();
    });

    document.getElementById('btnToggleBookFilter').addEventListener('click', () => {
      document.getElementById('filterDrawer').classList.add('hidden');
      const drawer = document.getElementById('bookFilterDrawer');
      const opening = drawer.classList.contains('hidden');
      if (opening) {
        state.draftSelectedBooks = new Set(state.selectedBooks);
        renderArenaBookFilter();
      }
      drawer.classList.toggle('hidden');
      if (opening) {
        document.getElementById('arenaBookSearchInput').focus();
      }
    });

    document.getElementById('arenaBookSearchInput').addEventListener('input', (ev) => {
      state.arenaBookQuery = ev.target.value;
      renderArenaBookFilter();
    });

    document.querySelectorAll('[data-book-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.bookPreset;
        if (preset === 'clear') {
          state.draftSelectedBooks.clear();
        } else if (preset === 'match-all') {
          const q = state.arenaBookQuery.trim();
          state.arenaBooks
            .filter((b) => matchesBookQuery(b, q))
            .forEach((b) => state.draftSelectedBooks.add(b.series_ja));
        }
        renderArenaBookFilter();
      });
    });

    document.getElementById('btnJumpToSuggestFromDrawer').addEventListener('click', () => {
      jumpToBookSuggestions(state.arenaBookQuery.trim());
    });

    document.getElementById('btnApplyBookFilter').addEventListener('click', () => {
      state.selectedBooks = Array.from(state.draftSelectedBooks);
      localStorage.setItem(STORAGE_KEYS.selectedBooks, JSON.stringify(state.selectedBooks));
      renderFilterSummaryBanner();
      document.getElementById('bookFilterDrawer').classList.add('hidden');
      loadNextMatch();
    });

    // Corpus Book Suggestion Tab controls
    document.getElementById('corpusSearchInput').addEventListener('input', (ev) => {
      state.corpusQuery = ev.target.value;
      state.corpusVisibleCount = state.corpusPageSize;
      renderCorpusTab();
    });

    document.getElementById('btnToggleCustomBookForm').addEventListener('click', () => {
      const form = document.getElementById('customBookForm');
      if (form.classList.contains('hidden')) {
        openCustomBookForm(state.corpusQuery.trim());
      } else {
        form.classList.add('hidden');
      }
    });

    document.getElementById('customBookForm').addEventListener('submit', handleCustomBookSubmit);
    document.getElementById('btnJumpToHumanContribute').addEventListener('click', () => {
      switchTab('agent');
      switchSubmitMode('human');
    });

    document.querySelectorAll('[data-corpus-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.corpusFilter = btn.dataset.corpusFilter;
        state.corpusVisibleCount = state.corpusPageSize;
        document.querySelectorAll('[data-corpus-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderCorpusTab();
      });
    });

    document.querySelectorAll('[data-corpus-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.corpusSort = btn.dataset.corpusSort;
        state.corpusVisibleCount = state.corpusPageSize;
        document.querySelectorAll('[data-corpus-sort]').forEach((b) => b.classList.toggle('active', b === btn));
        renderCorpusTab();
      });
    });

    document.getElementById('btnLoadMoreCorpus').addEventListener('click', () => {
      state.corpusVisibleCount += state.corpusPageSize;
      renderCorpusTab();
    });

    document.querySelectorAll('[data-filter-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.filterPreset;
        if (preset === 'clear') {
          state.draftSelectedIds.clear();
        } else if (preset === 'flagship-models') {
          state.draftSelectedIds = new Set(
            state.participants.filter((p) => p.kind === 'model' && p.model_tier !== 'local').map((p) => p.id)
          );
        } else if (preset === 'local-models') {
          state.draftSelectedIds = new Set(
            state.participants.filter((p) => p.kind === 'model' && p.model_tier === 'local').map((p) => p.id)
          );
        } else if (preset === 'all-tw') {
          state.draftSelectedIds = new Set(
            state.participants.filter((p) => p.kind === 'tw_translator' && p.model_tier !== 'fan').map((p) => p.id)
          );
        } else if (preset === 'match-all') {
          const q = state.participantQuery.trim();
          state.participants
            .filter((p) => matchesParticipantQuery(p, q))
            .forEach((p) => state.draftSelectedIds.add(p.id));
        } else if (preset === 'all') {
          state.draftSelectedIds = new Set(state.participants.map((p) => p.id));
        }
        renderFilterCheckboxes();
      });
    });

    document.getElementById('btnApplyFilter').addEventListener('click', () => {
      state.selectedIds = Array.from(state.draftSelectedIds);
      localStorage.setItem(STORAGE_KEYS.selectedIds, JSON.stringify(state.selectedIds));
      renderFilterSummaryBanner();
      document.getElementById('filterDrawer').classList.add('hidden');
      loadNextMatch();
    });

    // Quick Reason Tags & Vote Buttons
    document.querySelectorAll('#quickReasonTags .tag-chip').forEach((chip) => {
      chip.addEventListener('click', () => chip.classList.toggle('selected'));
    });

    document.querySelectorAll('.vote-btn').forEach((btn) => {
      btn.addEventListener('click', () => submitVote(btn.dataset.outcome));
    });

    document.getElementById('btnSkipMatch').addEventListener('click', () => loadNextMatch());
    document.getElementById('btnSkipMatchMobile').addEventListener('click', () => loadNextMatch());
    document.getElementById('btnToggleMobileReason').addEventListener('click', (ev) => {
      const drawer = document.getElementById('reasonDrawer');
      const isOpen = drawer.classList.toggle('mobile-open');
      ev.currentTarget.textContent = isOpen ? '收起评判理由' : '+ 选填评判理由';
      if (isOpen) {
        document.getElementById('voteReasonInput').focus();
      }
    });
    document.getElementById('btnNextMatch').addEventListener('click', () => loadNextMatch());
    document.getElementById('btnRevokeVote').addEventListener('click', () => revokeCurrentVote());
    document.getElementById('btnFinishSession').addEventListener('click', () => showSessionSummary());
    document.getElementById('btnFinishFromReveal').addEventListener('click', () => showSessionSummary());
    document.getElementById('btnStartNewSession').addEventListener('click', () => resetNewSession());

    // Keyboard shortcuts
    window.addEventListener('keydown', (ev) => {
      if (state.tab !== 'arena') return;
      const tag = (ev.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (!document.getElementById('modalAnnotator').classList.contains('hidden')) return;
      if (!document.getElementById('modalSessionSummary').classList.contains('hidden')) return;

      if (!state.votedReveal) {
        if (ev.key === '1' || ev.key === 'ArrowLeft') submitVote('left');
        else if (ev.key === '2' || ev.key === 'ArrowDown') submitVote('tie');
        else if (ev.key === '3' || ev.key === 'ArrowRight') submitVote('right');
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        loadNextMatch();
      }
    });

    // Annotator Modal
    document.getElementById('btnAnnotatorBadge').addEventListener('click', () => openModal('modalAnnotator'));
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.getElementById('formNewAnnotator').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const nickname = document.getElementById('inputNewNickname').value.trim();
      if (!nickname) return;
      try {
        const res = await apiFetch('/api/annotator/register', {
          method: 'POST',
          body: JSON.stringify({ nickname }),
        });
        state.annotator = res;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(res));
        renderAnnotatorUI();
        closeModal('modalAnnotator');
        showToast(`欢迎，${res.nickname}！恢复码已自动保存在本机`);
        if (!state.currentMatch) loadNextMatch();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('formRecoverAnnotator').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const recovery_code = document.getElementById('inputRecoveryCode').value.trim();
      if (!recovery_code) return;
      try {
        const res = await apiFetch('/api/annotator/recover', {
          method: 'POST',
          body: JSON.stringify({ recovery_code }),
        });
        state.annotator = res;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(res));
        renderAnnotatorUI();
        closeModal('modalAnnotator');
        showToast(`已恢复身份：${res.nickname}`);
        if (!state.currentMatch) loadNextMatch();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btnCopyRecoveryCode').addEventListener('click', () => {
      if (state.annotator?.recovery_code) {
        navigator.clipboard.writeText(state.annotator.recovery_code);
        showToast('恢复码已复制到剪贴板');
      }
    });

    // Leaderboard Filter
    document.querySelectorAll('[data-lb-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.lbFilter = btn.dataset.lbFilter;
        document.querySelectorAll('[data-lb-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderLeaderboard();
      });
    });
    document.getElementById('btnRefreshLb').addEventListener('click', () => loadLeaderboard());

    // Agent & Personal Translator Submission
    document.querySelectorAll('[data-submit-mode]').forEach((btn) => {
      btn.addEventListener('click', () => switchSubmitMode(btn.dataset.submitMode));
    });
    document.getElementById('hcFileJa').addEventListener('change', (ev) => handleContribFileChange('ja', ev.target));
    document.getElementById('hcFileZh').addEventListener('change', (ev) => handleContribFileChange('zh', ev.target));
    document.getElementById('humanContributeForm').addEventListener('submit', handleHumanContribSubmit);
    document.getElementById('btnCopyHcToken').addEventListener('click', () => {
      const tok = document.getElementById('hcTokenCode').textContent;
      if (tok) {
        navigator.clipboard.writeText(tok);
        showToast('回执凭证已复制');
      }
    });
    document.getElementById('btnCheckHcStatus').addEventListener('click', lookupHumanContribStatus);

    document.getElementById('agentRegisterForm').addEventListener('submit', handleAgentRegister);
    document.getElementById('btnCopyAgentPrompt').addEventListener('click', () => {
      const txt = document.getElementById('agPromptTextarea').value;
      if (txt) {
        navigator.clipboard.writeText(txt);
        showToast('Agent 引导 Prompt 已复制');
      }
    });
    document.getElementById('btnCheckAgStatus').addEventListener('click', lookupAgentStatus);

    // Admin
    document.getElementById('btnAdminLogin').addEventListener('click', loadAdminOverview);
    document.getElementById('btnAdminRefresh').addEventListener('click', loadAdminOverview);
    document.getElementById('btnTriggerHfSync').addEventListener('click', async () => {
      showToast('正在推送数据到 Hugging Face…');
      try {
        const res = await apiFetch('/api/admin/sync-hf', { method: 'POST', body: '{}' });
        showToast(`同步成功（共 ${res.votesCount} 条投票）`);
        loadAdminOverview();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // --- Boot ---
  (async function boot() {
    initPreferences();
    bindEvents();
    await Promise.all([initAnnotator(), loadParticipants()]).catch((e) => console.error(e));
    if (state.annotator) {
      loadNextMatch();
    } else {
      document.getElementById('psgIdTag').textContent = '待开始';
      document.getElementById('psgBookTitle').textContent = '设置昵称 ID 后即可开始盲评';
      document.getElementById('paragraphRows').innerHTML =
        '<div style="padding:44px;text-align:center;color:var(--ink-secondary)">设置昵称 ID 后即可开始盲评。</div>';
      openModal('modalAnnotator');
    }
  })();
})();
