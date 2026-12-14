// 只读识别页面已展示的每日沟通/投递额度提示；不关闭弹窗、不继续点击。
(function () {
  const VERSION = '2026-10-21.1';
  if (window.JobCopilotSiteNotice && window.JobCopilotSiteNotice.version === VERSION) return;

  const DAILY = /每日|每天|今日|今天|当日|当天|本日/;
  const CONTACT = /投递|沟通|建联|联系(?:招聘者|招聘方|牛人|人数|次数)?|发起对话/;
  const QUOTA = /最多|至多|上限|限额|额度|名额|用完|用尽|耗尽|不超过|不能再|无法继续/;
  const NOTICE_SELECTORS = 'dialog,[role="dialog"],[role="alert"],[aria-modal="true"],[class*="dialog"],[class*="Dialog"],[class*="modal"],[class*="Modal"],[class*="toast"],[class*="Toast"],[class*="notice"],[class*="Notice"],[class*="alert"],[class*="Alert"],[class*="popover"],[class*="Popover"],[class*="tips"],[class*="tip-"],[class*="limit"]';
  const JOB_SELECTORS = '.job-card-wrapper,.job-card-box,.job-card,.job-list-box,.job-list-container,.job-detail-box,.job-detail,.detail-content,.job-sec-text,[class*="job-desc"],[class*="job-description"]';

  function classify(value, blocking) {
    const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    if (!DAILY.test(text) || !CONTACT.test(text) || !QUOTA.test(text)) return null;
    const notice = { code: 'DAILY_NOTICE', text, blocking: blocking === true };
    const maximum = text.match(/(?:每日|每天|今日|今天|当日|当天|本日)[^。；!！？]{0,40}?(?:最多|至多|不超过|上限(?:为|是)?|限额(?:为|是)?)[^\d。；!！？]{0,16}(\d+)/)
      || text.match(/(?:最多|至多|不超过|上限(?:为|是)?|限额(?:为|是)?)[^\d。；!！？]{0,16}(\d+)/);
    const used = text.match(/已(?:经)?\s*(?:投递|沟通|建联|发起(?:沟通|联系)?|联系|使用|用掉|用)[^\d。；!！？]{0,10}(\d+)/);
    const fraction = text.match(/(?:投递|沟通|建联|联系|名额|额度)[^\d。；!！？]{0,12}(\d+)\s*[/／]\s*(\d+)/);
    if (maximum) notice.limit = Number(maximum[1]);
    if (used) notice.current = Number(used[1]);
    if (fraction) {
      notice.current = Number(fraction[1]);
      notice.limit = Number(fraction[2]);
    }
    const reachedPhrase = /(?:已(?:经)?(?:达(?:到)?|超(?:过)?)|达到|超出|超过|触及|已满)[^。；!！？]{0,16}(?:上限|限额|额度)/g;
    const reached = Array.from(text.matchAll(reachedPhrase)).some(match => !/(?:未|没(?:有)?|即将|将要|快要|接近|避免|不要|请勿|不能|不应|不得)\s*$/.test(text.slice(Math.max(0, match.index - 8), match.index)))
      || /(?:次数|名额|额度)[^。；!！？]{0,10}(?:已(?:经)?(?:用完|用尽)|耗尽)/.test(text)
      || /(?:今日|今天|当日|当天|本日)[^。；!！？]{0,20}(?:不能再|无法继续)(?:投递|沟通|建联|联系)/.test(text);
    // 剩余额度提醒与真正到达上限分开；只说明“每日上限”的提示不推断为用尽。
    const hasCounts = notice.limit > 0 && notice.current !== undefined;
    if (hasCounts ? notice.current >= notice.limit : reached) notice.code = 'DAILY_LIMIT';
    return notice;
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return el.getClientRects().length > 0;
  }

  function modal(el) {
    if (el.closest('dialog,[role="dialog"],[aria-modal="true"],[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"]')) return true;
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      if (style.position === 'fixed' && style.pointerEvents !== 'none' && rect.width >= window.innerWidth * 0.8 && rect.height >= window.innerHeight * 0.8) return true;
    }
    return false;
  }

  function read() {
    const candidates = Array.from(document.querySelectorAll(NOTICE_SELECTORS));
    // 兼容未标语义角色、类名也不含 dialog 的固定弹层；不扫描职位正文。
    for (const el of document.querySelectorAll('body > div')) {
      if (getComputedStyle(el).position === 'fixed' && candidates.indexOf(el) < 0) candidates.push(el);
    }
    let best = null;
    for (const el of candidates) {
      if (el.closest(JOB_SELECTORS) || el.querySelector(JOB_SELECTORS) || !visible(el)) continue;
      const notice = classify(el.innerText || '', modal(el));
      if (!notice) continue;
      const score = (notice.code === 'DAILY_LIMIT' ? 8 : 0) + (notice.blocking ? 4 : 0) + (notice.current !== undefined ? 2 : 0) + (notice.limit !== undefined ? 1 : 0);
      if (!best || score > best.score || (score === best.score && notice.text.length < best.notice.text.length)) best = { notice, score };
    }
    return best ? best.notice : null;
  }

  window.JobCopilotSiteNotice = { version: VERSION, read, classify };
})();
