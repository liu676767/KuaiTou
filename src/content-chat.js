// ===== 聊天页 content script：打开会话 + 先发图片 + 再发招呼语 =====
(function () {
  const VERSION = '2026-10-21.1';
  const previous = window.__bossToudiChatState;
  if (previous && previous.version === VERSION) return;
  if (window.__bossToudiChat && !previous) {
    window.__bossToudiChatNeedsReload = true;
    return; // 旧匿名监听器无法安全移除，由后台提示手动刷新该页面。
  }
  if (previous && previous.listener) chrome.runtime.onMessage.removeListener(previous.listener);
  window.__bossToudiChat = true;
  window.__bossToudiChatNeedsReload = false;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function checkNotice(context) {
    const notice = window.JobCopilotSiteNotice ? window.JobCopilotSiteNotice.read() : null;
    if (notice) context.notice = notice;
    if (notice && (notice.blocking || notice.code === 'DAILY_LIMIT')) {
      const error = new Error(notice.text);
      error.notice = notice;
      error.code = notice.code;
      error.safeToRetry = !context.sendStarted;
      if (context.sendStarted) error.uncertain = true;
      throw error;
    }
    return notice;
  }

  function actionError(error) {
    const result = { success: false, error: error.message || String(error) };
    for (const key of ['notice', 'code', 'safeToRetry', 'uncertain']) if (error[key] !== undefined) result[key] = error[key];
    return result;
  }

  function actionResult(result, context) {
    if (context.notice) result.notice = context.notice;
    return result;
  }

  // 多选择器找第一个可见元素
  function findVisible(selList) {
    for (const sel of selList) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        if (el && (el.offsetParent !== null || getComputedStyle(el).position === 'fixed')) return el;
      }
    }
    return null;
  }
  async function waitVisible(selList, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const el = findVisible(selList);
      if (el) return el;
      await sleep(250);
    }
    return null;
  }

  const INPUT_SELS = ['div#chat-input', '#chat-input', 'div.chat-input', '.chat-input[contenteditable]', '[contenteditable="true"]', 'textarea.input-area', '.chat-editor textarea', 'textarea[placeholder]', 'textarea'];
  const SEND_SELS = ['button.btn-send', '.btn-send', 'button[class*="send"]', '[class*="send-btn"]'];
  const IMG_SELS = ['.btn-sendimg input[type=file]', '.toolbar input[type=file]', 'input[type=file]'];

  // 诊断：把页面里可编辑元素结构dump成字符串（找不到输入框时回传，便于定位）
  function dumpInputs() {
    const out = [];
    document.querySelectorAll('[contenteditable="true"], textarea, div[id*="input"], div[class*="input"]').forEach((el, i) => {
      if (i < 8) out.push(el.tagName + '#' + (el.id || '') + '.' + (typeof el.className === 'string' ? el.className.slice(0, 40) : ''));
    });
    return out.join(' | ') || '无可编辑元素';
  }

  function dataURLtoFile(dataUrl, name) {
    const parts = dataUrl.split(',');
    const mime = parts[0].match(/:(.*?);/)[1];
    const bin = atob(parts[1]);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new File([arr], name || 'resume.png', { type: mime });
  }

  async function openConversation(company, hrName, position, context) {
    await waitVisible([SELECTORS.chat.userList], 8000);
    checkNotice(context);
    const items = Array.from(document.querySelectorAll(SELECTORS.chat.userList));
    if (!items.length) return { ok: false, err: '会话列表为空' };
    let target = null;
    const ck = (company || '').replace(/\s/g, '');
    const hk = (hrName || '').replace(/\s/g, '');
    const pk = (position || '').replace(/\s/g, '');
    for (const li of items) {
      const tx = (li.textContent || '').replace(/\s/g, '');
      if (ck && tx.indexOf(ck) >= 0) { target = li; break; }
      if (pk && tx.indexOf(pk) >= 0) { target = li; break; }
      if (hk && tx.indexOf(hk) >= 0) { target = li; break; }
    }
    if (!target) target = items[0]; // 兜底：最新一条（刚建联的通常在顶部）
    target.click();
    await sleep(1600);
    checkNotice(context);
    return { ok: true };
  }

  async function sendImage(image, context) {
    checkNotice(context);
    if (!image) return true;
    const input = findVisible(IMG_SELS) || document.querySelector('input[type=file]');
    if (!input) return false;
    const file = dataURLtoFile(image, 'resume.png');
    const dt = new DataTransfer();
    dt.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'files').set;
    checkNotice(context);
    setter.call(input, dt.files);
    context.sendStarted = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(2500);
    checkNotice(context);
    return true;
  }

  function inputText(el) { return (el.isContentEditable || el.getAttribute('contenteditable') === 'true') ? (el.textContent || '') : (el.value || ''); }

  function pressEnter(el) {
    const opt = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opt));
    el.dispatchEvent(new KeyboardEvent('keypress', opt));
    el.dispatchEvent(new KeyboardEvent('keyup', opt));
  }

  async function sendText(greeting, context) {
    checkNotice(context);
    const input = await waitVisible(INPUT_SELS, 8000);
    checkNotice(context);
    if (!input) return { ok: false, err: '未找到输入框｜页面候选：' + dumpInputs() };
    input.focus();
    await sleep(300);
    checkNotice(context);
    const editable = input.isContentEditable || input.getAttribute('contenteditable') === 'true';
    if (editable) {
      input.textContent = greeting;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: greeting }));
    } else {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, greeting);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(700);
    checkNotice(context);
    if (!inputText(input).trim()) return { ok: false, err: '文字未填入输入框' };

    const before = document.querySelectorAll(SELECTORS.chat.messageSent).length;
    // 以回车为主发送
    context.sendStarted = true;
    pressEnter(input);
    // 兜底：若有发送按钮也点一下
    checkNotice(context);
    const btn = findVisible(SEND_SELS);
    if (btn && !btn.classList.contains('disabled') && !btn.disabled) btn.click();

    // 验证：输入框被清空 或 新增自己消息气泡 => 成功
    for (let i = 0; i < 12; i++) {
      await sleep(300);
      checkNotice(context);
      const cleared = !inputText(input).trim();
      const after = document.querySelectorAll(SELECTORS.chat.messageSent).length;
      if (cleared || after > before) return { ok: true };
    }
    return { ok: false, err: '发送未确认（输入框未清空、未见新气泡）' };
  }

  async function doSend(msg) {
    const context = { sendStarted: false };
    checkNotice(context);
    const oc = await openConversation(msg.company, msg.hrName, msg.position, context);
    if (!oc.ok) return { success: false, error: oc.err };
    const imgOk = await sendImage(msg.image, context);
    await sleep(800);
    checkNotice(context);
    const tr = await sendText(msg.greeting, context);
    if (!tr.ok) return actionResult({ success: false, error: tr.err, safeToRetry: !context.sendStarted, uncertain: context.sendStarted }, context);
    return actionResult({ success: true, imageOk: imgOk }, context);
  }

  // 发给当前已打开的会话（点继续沟通后跳进来的就是目标岗位，无需匹配）
  async function sendActive(image, greeting) {
    const context = { sendStarted: false };
    checkNotice(context);
    let input = await waitVisible(INPUT_SELS, 6000);
    checkNotice(context);
    if (!input) {
      const items = document.querySelectorAll(SELECTORS.chat.userList);
      if (items[0]) { items[0].click(); await sleep(1500); }
      checkNotice(context);
      input = await waitVisible(INPUT_SELS, 6000);
      checkNotice(context);
    }
    if (!input) return { success: false, error: '未找到输入框｜' + dumpInputs() };
    const imgOk = await sendImage(image, context);
    await sleep(800);
    checkNotice(context);
    const tr = await sendText(greeting, context);
    if (!tr.ok) return actionResult({ success: false, error: tr.err, safeToRetry: !context.sendStarted, uncertain: context.sendStarted }, context);
    return actionResult({ success: true, imageOk: imgOk }, context);
  }

  const listener = (msg, sender, sendResponse) => {
    if (msg.type === 'GET_SITE_NOTICE') {
      try { sendResponse({ success: true, notice: window.JobCopilotSiteNotice ? window.JobCopilotSiteNotice.read() : null }); }
      catch (error) { sendResponse(actionError(error)); }
      return;
    }
    if (msg.type === 'SEND') {
      doSend(msg).then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
    if (msg.type === 'SEND_ACTIVE') {
      sendActive(msg.image, msg.greeting).then(r => sendResponse(r)).catch(e => sendResponse(actionError(e)));
      return true;
    }
  };
  window.__bossToudiChatState = { version: VERSION, listener };
  chrome.runtime.onMessage.addListener(listener);
})();
