// ===== 搜索页 content script：收集岗位 + 建立联系（立即沟通→继续沟通跳聊天页）=====
(function () {
  const VERSION = '2026-12-12.3';
  const previous = window.__bossToudiSearchState;
  if (previous && previous.version === VERSION) return;
  if (window.__bossToudiSearch && !previous) {
    window.__bossToudiSearchNeedsReload = true;
    return; // 旧匿名监听器无法安全移除，由后台提示手动刷新该页面。
  }
  if (previous && previous.listener) chrome.runtime.onMessage.removeListener(previous.listener);
  if (previous && previous.cancel) previous.cancel();
  window.__bossToudiSearch = true;
  window.__bossToudiSearchNeedsReload = false;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  let searchToken = 0;

  function checkSearch(context) {
    if (context.searchToken === undefined) return;
    if (context.searchToken !== searchToken || Date.now() >= context.deadline) {
      const error = new Error(context.searchToken !== searchToken ? '岗位定位已取消' : '岗位定位超时，未点击其他岗位');
      error.code = context.searchToken !== searchToken ? 'SEARCH_CANCELLED' : 'POSITION_TIMEOUT';
      error.safeToRetry = true;
      throw error;
    }
  }

  function checkNotice(context) {
    checkSearch(context);
    const notice = window.JobCopilotSiteNotice ? window.JobCopilotSiteNotice.read() : null;
    if (notice) context.notice = notice;
    if (notice && (notice.blocking || notice.code === 'DAILY_LIMIT')) {
      const error = new Error(notice.text);
      error.notice = notice;
      error.code = notice.code;
      error.safeToRetry = !context.contactStarted;
      if (context.contactStarted) { error.uncertain = true; error.contactStarted = true; }
      throw error;
    }
    return notice;
  }

  function actionError(error) {
    const result = { success: false, error: error.message || String(error) };
    for (const key of ['notice', 'code', 'safeToRetry', 'uncertain', 'contactStarted']) if (error[key] !== undefined) result[key] = error[key];
    return result;
  }

  function actionResult(result, context) {
    if (context.notice) result.notice = context.notice;
    return result;
  }

  function getCards() { return Array.from(document.querySelectorAll(SELECTORS.jobs.jobCard)); }

  function attachedShadowRoot(el) {
    try {
      if (chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function') return chrome.dom.openOrClosedShadowRoot(el) || el.shadowRoot || null;
    } catch (e) {}
    return el.shadowRoot || null;
  }

  // 普通 textContent 不包含组件内部的 Shadow DOM；只读合并实际展示的文本。
  function composedText(node, depth) {
    if (!node || (depth || 0) > 12) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (/^(STYLE|SCRIPT|NOSCRIPT|TEMPLATE)$/.test(node.tagName || '')) return '';
    const shadow = node.nodeType === 1 || node.tagName ? attachedShadowRoot(node) : null;
    let children;
    if (shadow) children = shadow.childNodes;
    else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') children = node.assignedNodes({ flatten: true });
    else children = node.childNodes;
    if (!children || !children.length) return node.innerText || node.textContent || '';
    return Array.from(children).map(child => composedText(child, (depth || 0) + 1)).join('');
  }

  // kanzhun-mix 将 U+E031..U+E03A 显示为 0..9；仅转换该字体下的薪资文本。
  function normalizedSalaryText(el) {
    const raw = composedText(el) || el.getAttribute('data-salary') || '';
    let text = raw;
    if (/[\ue031-\ue03a]/.test(raw)) {
      let fontFamily = '';
      try { fontFamily = getComputedStyle(el).fontFamily || ''; } catch (e) {}
      if (/(?:^|[\s,"'])kanzhun-mix(?:$|[\s,"'])/i.test(fontFamily)) {
        text = raw.replace(/[\ue031-\ue03a]/g, ch => String(ch.charCodeAt(0) - 0xe031));
      }
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  // 薪资可能使用 salary / job-salary 等不同类名；保留日薪、月薪和薪数单位。
  function readSalary(card) {
    const pattern = /\d+(?:\.\d+)?\s*(?:[kKwW千万](?=\s*[-~～—–至]))?\s*(?:[-~～—–至]\s*\d+(?:\.\d+)?\s*)?(?:[kKwW千万](?:元)?(?:\s*[/／]\s*(?:小时|天|日|月|年|时))?|(?:元\s*)?[/／]\s*(?:小时|天|日|月|年|时)|元\s*(?:每|一)?(?:小时|天|日|月|年|时))(?:\s*[·•×xX*]\s*\d+\s*薪)?/;
    const salaryEls = card.querySelectorAll(SELECTORS.jobs.jobSalary + ', .salary, [class*="salary"], [class*="Salary"], [data-salary]');
    let amountOnly = '';
    let unreadable = false;
    for (const el of salaryEls) {
      const text = normalizedSalaryText(el);
      // 未知字形不截取其中的半段金额，避免把不完整薪资当作准确金额。
      if (/[\ue000-\uf8ff]/.test(text)) { unreadable = true; continue; }
      const match = text.match(pattern);
      if (match) return match[0].trim();
      if (/^(?:薪资)?面议$/.test(text)) return text;
      if (/^\d[\d\s.,\-~～—–至]*$/.test(text)) amountOnly = text;
    }
    if (unreadable) return '';
    // 兼容金额与单位分在相邻元素的卡片；仅匹配明确的薪资单位。
    const text = (card.innerText || card.textContent || '').replace(/\s+/g, ' ');
    const match = text.match(pattern);
    return match ? match[0].trim() : amountOnly;
  }

  function parseCard(card) {
    const nameEl = card.querySelector(SELECTORS.jobs.jobName);
    const salEl = card.querySelector(SELECTORS.jobs.jobSalary);
    const linkEl = card.querySelector('a[href*="/job_detail/"]') || card.querySelector('a[ka][href]') || card.querySelector('a');
    const link = linkEl ? linkEl.href : '';
    const m = link.match(/job_detail\/([^.?]+)\.html/);
    const id = (m && m[1]) || ((nameEl ? nameEl.textContent.trim() : '') + '|' + (salEl ? salEl.textContent.trim() : ''));
    const tags = Array.from(card.querySelectorAll(SELECTORS.jobs.tagList)).map(t => t.textContent.trim()).filter(Boolean);
    let company = '';
    const compEl = card.querySelector('.company-name a, .company-name, [class*="company-name"], .boss-info .company-name, .company-info a, [class*="company"] a') || card.querySelector('.boss-info .boss-name');
    if (compEl) company = compEl.textContent.trim();
    return {
      id: id,
      name: nameEl ? nameEl.textContent.trim() : '未知岗位',
      area: composedText(card.querySelector('.job-area, .job-area-wrapper, .job-location, .job-address, .job-info .area, .job-card-footer .location, .job-card-footer .area, .job-card-footer .company-location, .job-card-footer .job-loc, .job-card-footer .job-area-text')).trim(),
      salary: readSalary(card),
      tags: tags,
      company: company,
      link: link
    };
  }

  // 旧标签页可能只加载了旧版 SELECTORS，收集时不依赖全局城市函数。
  function matchesJobCity(area, city) {
    return city === '全国' || (area || '').trim().replace(/^浙江省/, '').startsWith(city);
  }

  function searchDirection(keyword) {
    if (/agent|智能体|大模型|人工智能|\brag\b|llm|\bai\b|AIGC/i.test(keyword)) return /agent|智能体|大模型|人工智能|生成式AI|AIGC|AI应用|AI技术|AI软件|AI开发|AI研发|AI工程|AI全栈|LLM|RAG\b|LangChain|LangGraph|Dify|知识库|模型应用/i;
    if (/java(?!script)|spring/i.test(keyword)) return /java(?!script)|spring|mybatis|jvm/i;
    if (/后端|服务端/.test(keyword)) return /后端|服务端|后台开发|java(?!script)|spring|fastapi|django|golang|node\.?js/i;
    if (/python/i.test(keyword)) return /python|django|fastapi|flask/i;
    return null;
  }

  // 只读取职位正文，切换卡片后不复用上一个岗位的描述。
  async function readScreeningJD(card, context) {
    const read = () => (document.querySelector('.job-sec-text, .job-detail-section .text, .job-detail-body .text, .job-detail-box .job-description, .job-detail-section .job-description, .job-detail .job-desc')?.innerText || '').trim();
    const before = read();
    if (before && card.matches?.('.active, .selected, [aria-selected="true"]')) return before.slice(0, 1800);
    if (!card.isConnected) return '';
    checkNotice(context);
    card.click();
    for (let i = 0; i < 6; i++) {
      await sleep(300);
      checkNotice(context);
      const text = read();
      if (text && text !== before) return text.slice(0, 1800);
    }
    return '';
  }

  async function scrape(count, excludeIds, city, keyword = '') {
    const direction = searchDirection(keyword);
    const skipped = [];
    // Return small batches so the worker can save progress between page calls.
    const context = { searchToken: ++searchToken, deadline: Date.now() + 25000 };
    const deadline = Date.now() + 20000;
    const seen = new Set((excludeIds || []).map(String));
    const observed = new Set();
    const jobs = [];
    let stall = 0;
    let stopReason = 'budget';
    while (Date.now() < deadline) {
      checkNotice(context);
      const cards = getCards();
      let discovered = 0;
      for (const c of cards) {
        if (Date.now() >= deadline) break;
        const j = parseCard(c);
        if (!j.id) continue;
        const id = String(j.id);
        // Previously saved jobs still count as list movement after a page reload.
        if (!observed.has(id)) { observed.add(id); discovered++; }
        if (seen.has(id) || !matchesJobCity(j.area, city)) continue;
        seen.add(id);
        if (direction && /制版|销售实习|电话销售|带货主播|前台接待|房产经纪|外卖骑手|客服实习/.test(j.name)) {
          skipped.push(id); continue;
        }
        if (keyword && !c.isConnected) continue;
        if (keyword) j.jd = await readScreeningJD(c, context);
        if (direction && !direction.test([j.name, ...j.tags, j.jd].join(' ').replace(/\s+/g, ''))) {
          skipped.push(id); continue;
        }
        jobs.push(j);
        if (jobs.length >= count) break;
      }
      if (jobs.length >= count) { stopReason = 'target'; break; }
      stall = discovered ? 0 : stall + 1;
      // Slow lazy loading gets several waits; a shortfall remains a shortfall.
      if (stall >= 8) { stopReason = 'stalled'; break; }
      if (Date.now() >= deadline) break;
      advanceList(cards);
      await sleep(1200);
    }
    checkNotice(context);
    return { success: true, jobs: jobs.slice(0, count), skipped, stopReason };
  }

  function findCardByJob(job) {
    const cards = getCards();
    const linkId = (job.link || '').match(/job_detail\/([^.?]+)\.html/);
    const targetId = linkId ? linkId[1] : job.id;
    for (const c of cards) { const j = parseCard(c); if (targetId && j.id === targetId) return c; }
    // A saved detail link identifies the actual job; never substitute a lookalike.
    if (linkId) return null;
    for (const c of cards) { const j = parseCard(c); if (j.name === job.name && (!job.company || j.company === job.company)) return c; }
    return null;
  }

  function listScroller(cards) {
    const scrollable = el => {
      if (!el || !(el.clientHeight > 0) || !(el.scrollHeight > el.clientHeight + 2)) return false;
      const style = getComputedStyle(el);
      return /auto|scroll|overlay/.test(style.overflowY || style.overflow || '');
    };
    for (let node = cards.length ? cards[cards.length - 1].parentElement : null; node; node = node.parentElement) {
      if (scrollable(node)) return node;
    }
    for (const node of document.querySelectorAll('.job-list-container, .job-list-box, [class*="job-list"]')) {
      if (scrollable(node)) return node;
    }
    return document.scrollingElement || document.documentElement || document.body;
  }

  function advanceList(cards) {
    const container = listScroller(cards);
    const before = Number(container && container.scrollTop) || 0;
    const last = cards[cards.length - 1];
    // scrollIntoView follows the real scrollable ancestor, including nested lists.
    if (last) last.scrollIntoView({ block: 'end', inline: 'nearest' });
    if (container && (Number(container.scrollTop) || 0) <= before + 1) {
      const distance = Math.max(Number(container.clientHeight) * 0.85 || 0, 500);
      container.scrollTop = before + distance;
    }
  }

  async function locateCard(job, context) {
    checkNotice(context);
    let card = findCardByJob(job);
    if (card) return { card, scanned: getCards().length };
    chrome.runtime.sendMessage({ type: 'LOG', level: 'info', text: '  当前列表尚未加载目标岗位，正在滚动定位...' }).catch(() => {});
    const seen = new Set();
    let stall = 0;
    for (let round = 0; round < 18 && Date.now() < context.deadline - 2400; round++) {
      checkNotice(context);
      const cards = getCards();
      let added = 0;
      for (const item of cards) {
        const id = parseCard(item).id;
        if (id && !seen.has(id)) { seen.add(id); added++; }
      }
      stall = added ? 0 : stall + 1;
      card = findCardByJob(job);
      if (card) return { card, scanned: seen.size };
      if (stall >= 5 && cards.length) break;
      advanceList(cards);
      await sleep(1200);
      checkNotice(context);
      card = findCardByJob(job);
      if (card) return { card, scanned: Math.max(seen.size, getCards().length) };
    }
    return { card: null, scanned: seen.size };
  }

  function missingCard(found) {
    return { success: false, code: 'JOB_NOT_FOUND', error: '已滚动检查 ' + found.scanned + ' 个岗位，当前搜索结果中仍未找到目标岗位（可能已下架或搜索结果变化），已跳过' };
  }

  function waitFor(sel, timeout) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) { clearInterval(iv); resolve(el); }
        else if (Date.now() - t0 > timeout) { clearInterval(iv); resolve(null); }
      }, 200);
    });
  }

  // 等待出现文字完全匹配的可见元素（用于弹窗"继续沟通"按钮）
  function waitForText(texts, timeout) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const els = document.querySelectorAll('a, button, span, div');
        for (const el of els) {
          const tx = (el.textContent || '').trim();
          if (texts.indexOf(tx) >= 0 && el.offsetParent !== null) { clearInterval(iv); resolve(el); return; }
        }
        if (Date.now() - t0 > timeout) { clearInterval(iv); resolve(null); }
      }, 200);
    });
  }

  // 直投模式只打开目标岗位，不读取详情正文。
  async function openJob(job) {
    const context = { contactStarted: false, searchToken: ++searchToken, deadline: Date.now() + 25000 };
    checkNotice(context);
    const found = await locateCard(job, context);
    const card = found.card;
    if (!card) return missingCard(found);
    card.scrollIntoView({ block: 'center' });
    await sleep(400);
    checkNotice(context);
    card.click();
    await sleep(1600);
    checkNotice(context);
    return actionResult({ success: true }, context);
  }

  // 点开卡片 → 抓取右侧详情面板的完整JD
  async function openJD(job) {
    const context = { contactStarted: false, searchToken: ++searchToken, deadline: Date.now() + 25000 };
    checkNotice(context);
    const found = await locateCard(job, context);
    const card = found.card;
    if (!card) return missingCard(found);
    card.scrollIntoView({ block: 'center' });
    await sleep(400);
    checkNotice(context);
    card.click();
    await sleep(1600);
    checkNotice(context);
    let jd = '';
    const det = document.querySelector('.job-detail-box, [class*="job-detail"], .detail-content, .job-detail');
    if (det) jd = (det.innerText || '').trim();
    if (!jd) {
      const secs = document.querySelectorAll('.job-sec-text, [class*="job-sec"], [class*="job-desc"]');
      jd = Array.from(secs).map(s => (s.innerText || '').trim()).filter(Boolean).join('\n');
    }
    return actionResult({ success: true, jd: jd.slice(0, 1800) }, context);
  }

  // 卡片已打开 → 点立即沟通 → 弹窗点"继续沟通"（跳转聊天页）
  async function goChat(job) {
    const context = { contactStarted: false };
    checkNotice(context);
    let btn = await waitFor(SELECTORS.jobs.immediateChatBtn, 5000);
    checkNotice(context);
    if (!btn) {
      const all = document.querySelectorAll('a, button, span');
      for (const el of all) { const tx = (el.textContent || '').trim(); if (tx === '立即沟通' || tx === '继续沟通') { btn = el; break; } }
    }
    if (!btn) { // 面板可能关了，重新点卡片
      const card = findCardByJob(job);
      if (card) { checkNotice(context); card.click(); await sleep(1200); checkNotice(context); btn = await waitFor(SELECTORS.jobs.immediateChatBtn, 4000); checkNotice(context); }
    }
    if (!btn) return { success: false, error: '未找到立即沟通按钮' };
    checkNotice(context);
    context.contactStarted = true;
    btn.click();
    await sleep(1500);
    checkNotice(context);
    const go = await waitForText(['继续沟通'], 4000);
    checkNotice(context);
    if (go) { go.click(); checkNotice(context); return actionResult({ success: true, navigated: true }, context); }
    return actionResult({ success: true, navigated: false }, context);
  }

  // 用户手动处理提醒后仅继续已建立的沟通，不重复点击“立即沟通”。
  async function continueChat() {
    const context = { contactStarted: true };
    checkNotice(context);
    const go = await waitForText(['继续沟通'], 4000);
    checkNotice(context);
    if (!go) return actionResult({ success: false, error: '请手动打开该岗位聊天页后继续', code: 'CHAT_NAVIGATION_REQUIRED', safeToRetry: false }, context);
    go.click();
    checkNotice(context);
    return actionResult({ success: true, navigated: true }, context);
  }

  const listener = (msg, sender, sendResponse) => {
    if (msg.type === 'CANCEL_SEARCH_ACTIONS') {
      searchToken++;
      sendResponse({ success: true });
      return;
    }
    if (msg.type === 'GET_SITE_NOTICE') {
      try { sendResponse({ success: true, notice: window.JobCopilotSiteNotice ? window.JobCopilotSiteNotice.read() : null }); }
      catch (error) { sendResponse(actionError(error)); }
      return;
    }
    if (msg.type === 'SCRAPE') {
      scrape(Math.max(1, Math.min(200, parseInt(msg.count) || 20)), msg.excludeIds, msg.city, msg.keyword).then(sendResponse).catch(e => sendResponse(actionError(e)));
      return true;
    }
    if (msg.type === 'OPEN_JD') {
      openJD(msg.job).then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
    if (msg.type === 'OPEN_JOB') {
      openJob(msg.job).then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
    if (msg.type === 'GO_CHAT' || msg.type === 'INITIATE' || msg.type === 'CREATE_CONV') {
      goChat(msg.job).then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
    if (msg.type === 'CONTINUE_CHAT') {
      continueChat().then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
  };
  window.__bossToudiSearchState = { version: VERSION, listener, cancel: () => { searchToken++; } };
  chrome.runtime.onMessage.addListener(listener);
})();
