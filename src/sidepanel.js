// 快投：沿用现有配置字段和后台消息协议。
const $ = id => document.getElementById(id);
const CFG_FIELDS = ['dsKey', 'aiProvider', 'bailianKey', 'bailianRegion', 'bailianModel', 'minScore', 'resumeText', 'jobRequirements', 'deliveryMode', 'greetingMode', 'fixedGreeting', 'keyword', 'city', 'count'];
const PHASE_LABELS = { idle: '未开始', collecting: '收集中', collect_incomplete: '收集数量不足', screening: 'AI 筛选中', review: '筛选完成，等待审核', delivering: '投递中', done: '已完成', stopped: '已停止', error: '任务出错', limited: '已达平台额度上限', interrupted: '任务已中断，请核对进度后重新选择岗位' };
const ACTIVE_PHASES = ['collecting', 'screening', 'delivering'];
let configLoaded = false, running = false, paused = false, phase = 'idle', reason = '', messageRevision = 0, reviewRevision = 0, toastTimer;
let commandPending = false, pollTimer, pollInFlight = false, disposed = false;
let processedIds = new Set(), uncertainIds = new Set(), pendingIds = new Set();
let deliveryOutcomes = Object.create(null);
let collection = null, collectedTotal = null, screenedTotal = 0;
function collectionNeedsScreening() {
  return !!collection && (collectedTotal === 0 || screenedTotal < collectedTotal);
}
function updateCollectionNotice() {
  const available = !running && collectionNeedsScreening();
  $('collectionNotice').hidden = !available;
  if (!available) return;
  const missing = Math.max(0, collection.target - collectedTotal);
  $('collectionNoticeText').textContent = collectedTotal === 0 ? '当前未收集到符合条件的岗位，可继续收集或更换关键词。' : '已收集 ' + collectedTotal + '/' + collection.target + ' 个岗位'
    + (screenedTotal ? '，已筛选 ' + screenedTotal + ' 个，可继续筛选剩余岗位。'
      : missing ? '，还差 ' + missing + ' 个。可继续收集，或先筛选现有岗位。' : '，可开始 AI 筛选。');
  $('btnContinueCollect').hidden = !missing || screenedTotal > 0;
  $('btnContinueCollect').disabled = !configLoaded || commandPending;
  $('btnScreenCollected').hidden = !collectedTotal;
  $('btnScreenCollected').textContent = screenedTotal ? '继续 AI 筛选' : '筛选现有岗位';
  $('btnScreenCollected').disabled = !configLoaded || commandPending;
}

function switchTab(view) {
  document.querySelectorAll('[data-tab]').forEach(button => {
    const active = button.dataset.tab === view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  document.querySelectorAll('[data-view]').forEach(section => { section.hidden = section.dataset.view !== view; });
  document.querySelector('.work-actions').hidden = view !== 'work';
  document.querySelector('.settings-actions').hidden = view !== 'settings';
  document.querySelector('.panel-content').scrollTop = 0;
}
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => switchTab(button.dataset.tab)));
$('adjustSettings').addEventListener('click', () => switchTab('settings'));
function toast(text) {
  clearTimeout(toastTimer);
  $('saved').textContent = text;
  $('saved').hidden = false;
  toastTimer = setTimeout(() => { $('saved').hidden = true; }, 3000);
}
function updateSummary() {
  $('searchLabel').textContent = $('keyword').value.trim() || '请设置岗位关键词';
  $('cityLabel').textContent = $('city').value.trim() || '全国';
  $('countLabel').textContent = '目标 ' + ($('count').value || '20') + ' 个岗位';
  updateReady();
}
function activeKey() { return $('aiProvider').value === 'bailian' ? 'bailianKey' : 'dsKey'; }
function updateProvider() {
  $('dsSettings').hidden = activeKey() !== 'dsKey';
  $('bailianSettings').hidden = activeKey() !== 'bailianKey';
  updateReady();
}
$('aiProvider').addEventListener('change', updateProvider);
function updateReady() {
  const configured = [activeKey(), 'resumeText', 'keyword'].every(id => $(id).value.trim());
  const statuses = { collect_incomplete: '待补齐', review: '待审核', stopped: '已停止', error: '任务出错', limited: '额度已用完', interrupted: '任务已中断', done: '已完成' };
  $('readyText').textContent = !configLoaded ? '加载中' : running ? (paused ? '已暂停' : '运行中') : statuses[phase] || (configured ? '已就绪' : '待配置');
  $('readyText').title = reason;
  document.querySelector('.ready').classList.toggle('needs-config', !configured && !running);
}
function isFastMode() { return $('deliveryMode').value === 'fast'; }
function updateGreetingMode() { $('fixedGreetingBody').hidden = isFastMode() || $('greetingMode').value !== 'fixed'; }
$('greetingMode').addEventListener('change', updateGreetingMode);
function updateDeliveryMode() {
  const fast = isFastMode();
  if (!fast) $('deliveryMode').value = 'standard';
  $('standardSendingSettings').hidden = fast;
  $('fastDeliveryHint').hidden = !fast;
  ['greetingMode', 'fixedGreeting', 'resumeImg', 'sendResumeImage'].forEach(id => { $(id).disabled = fast; });
  updateGreetingMode(); updateSelection();
}
$('deliveryMode').addEventListener('change', updateDeliveryMode);
function showImg(dataUrl, name) {
  const image = document.createElement('img');
  image.className = 'image-preview'; image.alt = '已上传简历图片的预览'; image.src = dataUrl;
  $('imgPrev').replaceChildren(image);
  document.querySelector('.upload-name').textContent = name || '已上传简历图片 · 点击更换';
}
$('resumeImg').addEventListener('change', event => {
  const file = event.target.files[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) return toast('请选择图片文件。');
  const reader = new FileReader();
  reader.onerror = () => toast('图片读取失败，请重新选择。');
  reader.onload = async event => {
    try {
      await chrome.storage.local.set({ resumeImage: event.target.result });
      showImg(event.target.result, file.name); toast('图片已保存，是否发送由开关决定。');
    } catch (error) { toast('图片保存失败：' + error.message); }
  };
  reader.readAsDataURL(file);
});
function readCfg() {
  const obj = {};
  CFG_FIELDS.forEach(field => { obj[field] = $(field).value.trim(); });
  obj.deliveryMode = isFastMode() ? 'fast' : 'standard';
  obj.sendResumeImage = $('sendResumeImage').checked;
  return obj;
}
function validateCount() {
  const score = $('minScore').value;
  if (!score || !Number.isInteger(Number(score)) || Number(score) < 0 || Number(score) > 100) {
    settingsError('最低分请填写 0–100 的整数。', 'minScore'); return false;
  }
  const count = Number($('count').value);
  if (!Number.isInteger(count) || count < 1 || count > 200) {
    settingsError('收集数量请填写 1–200 的整数。', 'count'); return false;
  }
  return true;
}
async function saveCfgSync() { await chrome.storage.local.set(readCfg()); updateSummary(); }
$('saveCfg').addEventListener('click', async () => {
  if (!configLoaded || !validateCount()) return;
  try { await saveCfgSync(); toast('配置已保存，切回工作台即可开始。'); }
  catch (error) { toast('配置保存失败：' + error.message); }
});
function settingsError(text, field) { addLog(text, 'error'); switchTab('settings'); $(field).focus(); toast(text); }
async function sendCommand(message) {
  const revision = messageRevision;
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (response?.state && revision === messageRevision) applyState(response.state);
    if (!response || response.ok !== true) throw new Error(response?.error || '后台未响应，请重新加载插件');
    return response;
  } catch (error) { toast(error.message); addLog(error.message, 'error'); return null; }
}
$('btnCollect').addEventListener('click', async () => {
  if (!configLoaded || running || commandPending || !validateCount()) return;
  for (const [field, text] of [[activeKey(), activeKey() === 'dsKey' ? '请先填写 DeepSeek API Key' : '请先填写阿里云百炼 API Key'], ['resumeText', '请先填写简历文字'], ['keyword', '请先填写岗位关键词']]) {
    if (!$(field).value.trim()) return settingsError(text, field);
  }
  setCommandPending(true);
  try {
    await saveCfgSync();
    const beforeReview = reviewRevision;
    if (await sendCommand({ type: 'START_COLLECT' })) {
      // A fast SCREENED event may already have supplied the new results.
      if (beforeReview === reviewRevision) clearReview();
    }
  } catch (error) { toast('配置保存失败：' + error.message); }
  finally { setCommandPending(false); }
});
for (const [id, type] of [['btnContinueCollect', 'CONTINUE_COLLECT'], ['btnScreenCollected', 'SCREEN_COLLECTED']]) {
  $(id).addEventListener('click', async () => {
    if (!configLoaded || running || commandPending || !collectionNeedsScreening()) return;
    setCommandPending(true);
    try { await saveCfgSync(); await sendCommand({ type }); }
    catch (error) { toast('配置保存失败：' + error.message); }
    finally { setCommandPending(false); }
  });
}
$('btnDeliver').addEventListener('click', async () => {
  if (!configLoaded || running || commandPending || collectionNeedsScreening()) return;
  const ids = Array.from(document.querySelectorAll('.job-item input:checked:not(:disabled)')).map(input => input.dataset.id);
  if (!ids.length) return toast('请至少勾选一个岗位。');
  const fast = isFastMode();
  if (!fast && $('greetingMode').value === 'fixed' && !$('fixedGreeting').value.trim()) return settingsError('请先填写固定招呼语', 'fixedGreeting');
  setCommandPending(true);
  try {
    if (!fast && $('sendResumeImage').checked) {
      const data = await chrome.storage.local.get('resumeImage');
      if (!data.resumeImage) return settingsError('请先上传简历图片，或关闭发送图片。', 'resumeImg');
    }
    await saveCfgSync(); addLog((fast ? '开始快速投递 ' : '开始投递 ') + ids.length + ' 个岗位' + (fast ? '，仅确认进入聊天，网站招呼请核对。' : ''), 'info');
    await sendCommand({ type: 'START_DELIVER', jobIds: ids });
  } catch (error) { toast('配置保存失败：' + error.message); }
  finally { setCommandPending(false); }
});
$('btnPause').addEventListener('click', async () => {
  if (!running || commandPending) return;
  setCommandPending(true);
  try { await sendCommand({ type: paused ? 'RESUME' : 'PAUSE' }); }
  finally { setCommandPending(false); }
});
$('btnStop').addEventListener('click', async () => {
  if (!running || commandPending) return;
  setCommandPending(true);
  try { await sendCommand({ type: 'STOP' }); }
  finally { setCommandPending(false); }
});
$('btnReset').addEventListener('click', async () => {
  if (commandPending) return;
  setCommandPending(true);
  try { if (await sendCommand({ type: 'RESET' })) clearReview(); }
  finally { setCommandPending(false); }
});
$('clearLog').addEventListener('click', () => $('log').replaceChildren());
function updateSelection() {
  const checks = Array.from(document.querySelectorAll('.job-item input:not(:disabled)'));
  const selected = checks.filter(input => input.checked).length;
  $('selectedCount').textContent = '已选 ' + selected + ' 个';
  const action = isFastMode() ? '快速投递' : '投递';
  $('deliverLabel').textContent = selected ? action + '选中的 ' + selected + ' 个岗位' : action + '选中岗位';
  $('btnDeliver').disabled = !configLoaded || running || commandPending || collectionNeedsScreening() || !selected;
  const bulkChecks = checks.filter(input => !uncertainIds.has(input.dataset.id));
  const bulkSelected = bulkChecks.filter(input => input.checked).length;
  $('selAll').checked = bulkChecks.length > 0 && bulkSelected === bulkChecks.length;
  $('selAll').indeterminate = bulkSelected > 0 && bulkSelected < bulkChecks.length;
  $('selAll').disabled = !bulkChecks.length;
}
$('selAll').addEventListener('change', event => {
  document.querySelectorAll('.job-item input:not(:disabled)').forEach(input => {
    // A result that needs checking must be selected deliberately, one job at a time.
    if (!event.target.checked || !uncertainIds.has(input.dataset.id)) input.checked = event.target.checked;
  }); updateSelection();
});
$('reviewList').addEventListener('change', updateSelection);
function setCommandPending(value) { commandPending = value; setRunning(running); }
function setRunning(value) {
  running = value;
  $('btnCollect').disabled = !configLoaded || running || commandPending;
  $('btnPause').disabled = !running || commandPending; $('btnStop').disabled = !running || commandPending;
  $('btnReset').disabled = commandPending;
  $('btnPause').textContent = paused ? '继续' : '暂停';
  updateSelection(); updateReady(); updateCollectionNotice();
  syncStatusPoll();
}
function applyState(state) {
  if (!state || typeof state !== 'object') return;
  phase = state.phase || phase;
  if (typeof state.paused === 'boolean') paused = state.paused;
  else if (!ACTIVE_PHASES.includes(phase)) paused = false;
  if (Object.prototype.hasOwnProperty.call(state, 'reason')) reason = String(state.reason || '');
  else if (state.phase && state.phase !== 'interrupted') reason = '';
  if (Array.isArray(state.pendingIds)) pendingIds = new Set(state.pendingIds.map(String));
  if (Object.prototype.hasOwnProperty.call(state, 'collection')) collection = state.collection;
  if (Number.isInteger(state.collectedCount)) collectedTotal = state.collectedCount;
  if (Array.isArray(state.screened)) screenedTotal = state.screened.length;
  if (collectedTotal !== null) $('collectedCount').textContent = collectedTotal;
  if (state.progress) $('progText').textContent = (state.progress.label ? state.progress.label + ' ' : '') + state.progress.cur + '/' + state.progress.total;
  updateJobStatuses(state);
  const label = paused ? '已暂停' : PHASE_LABELS[phase] || phase;
  $('phaseText').textContent = label + (reason ? '：' + reason : '');
  $('phaseText').title = $('phaseText').textContent;
  const step = { collecting: 0, collect_incomplete: 0, screening: 1, review: 2, delivering: 3, done: 4 }[phase];
  document.querySelectorAll('.step').forEach((element, index) => {
    element.classList.toggle('done', step !== undefined && index < step);
    element.classList.toggle('current', index === step);
    element.querySelector('b').textContent = step !== undefined && index < step ? '✓' : String(index + 1);
  });
  setRunning(ACTIVE_PHASES.includes(phase));
  if (phase === 'idle') $('progText').textContent = '';
}
function syncStatusPoll() {
  if (disposed || !running || paused) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    return;
  }
  if (pollTimer || pollInFlight) return;
  pollTimer = setTimeout(async () => {
    pollTimer = undefined;
    if (disposed || !running || paused) return;
    pollInFlight = true;
    const revision = messageRevision;
    try {
      const snapshot = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      if (!disposed && revision === messageRevision && snapshot) applyState(snapshot.state || snapshot);
    } catch (error) {
      // A temporary runtime disconnect must not erase delivery progress or claim success.
      if (!disposed && revision === messageRevision) {
        $('phaseText').textContent = '后台连接暂时中断，正在重新确认任务状态';
        $('phaseText').title = $('phaseText').textContent;
      }
    } finally { pollInFlight = false; syncStatusPoll(); }
  }, 10000);
}
window.addEventListener('pagehide', () => { disposed = true; syncStatusPoll(); });
window.addEventListener('pageshow', () => { disposed = false; syncStatusPoll(); });
function clearReview() {
  reviewRevision++;
  screenedTotal = 0;
  $('reviewList').innerHTML = '<p class="empty-state">收集并筛选岗位后，在这里审核结果。</p>';
  $('reviewCount').textContent = '等待筛选';
  ['matchedCount', 'skippedCount'].forEach(id => { $(id).textContent = '0'; });
  $('collectedCount').textContent = collectedTotal || 0;
  updateSelection(); updateCollectionNotice();
}
function esc(value) { return String(value ?? '').replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char])); }
function renderReview(screened) {
  if (!Array.isArray(screened)) return;
  reviewRevision++;
  screenedTotal = screened.length;
  const matched = screened.filter(job => job.match), skipped = screened.filter(job => !job.match);
  matched.sort((a, b) => (b.score || 0) - (a.score || 0));
  $('collectedCount').textContent = collectedTotal === null ? screened.length : collectedTotal; $('matchedCount').textContent = matched.length; $('skippedCount').textContent = skipped.length;
  $('reviewCount').textContent = '匹配 ' + matched.length + ' / ' + screened.length;
  $('reviewList').innerHTML = matched.concat(skipped).map(job =>
    '<div class="job job-item' + (job.match ? '' : ' skipped skip') + '"><input type="checkbox" ' + (!job.match || processedIds.has(String(job.id)) ? 'disabled' : uncertainIds.has(String(job.id)) || (pendingIds.size && !pendingIds.has(String(job.id))) ? '' : 'checked')
    + ' data-id="' + esc(job.id) + '" aria-label="选择 ' + esc(job.name) + '"><div class="job-main"><div class="job-title">' + esc(job.name) + '</div>'
    + '<div class="job-salary">' + esc(job.salary || '薪资未获取') + '</div>'
    + '<div class="company"><svg aria-hidden="true"><use href="#building"/></svg>' + esc(job.company || '公司未获取') + (job.area ? ' · ' + esc(job.area) : '') + '</div>'
    + '<div class="reason">' + (Number.isInteger(job.score) ? job.score + ' 分 · ' : '') + esc(job.reason) + '</div><div class="job-status small-note" role="status"></div></div></div>'
  ).join('') || '<p class="empty-state">暂无岗位，请调整条件后重新筛选。</p>';
  updateJobStatuses({});
  updateSelection(); updateCollectionNotice();
}
function updateJobStatuses(state) {
  const oldProcessed = processedIds, oldUncertain = uncertainIds;
  if (Array.isArray(state.processedIds)) processedIds = new Set(state.processedIds.map(String));
  if (Array.isArray(state.uncertainIds)) uncertainIds = new Set(state.uncertainIds.map(String));
  if (state.deliveryOutcomes && typeof state.deliveryOutcomes === 'object' && !Array.isArray(state.deliveryOutcomes)) {
    deliveryOutcomes = Object.assign(Object.create(null), state.deliveryOutcomes);
  }
  document.querySelectorAll('.job-item').forEach(row => {
    const input = row.querySelector('input');
    if (!input) return;
    const id = input.dataset.id, processed = processedIds.has(id), uncertain = uncertainIds.has(id);
    input.disabled = row.classList.contains('skip') || processed;
    if (processed || (uncertain && !oldUncertain.has(id))) input.checked = false;
    // Avoid resetting the user's choices while live PHASE snapshots arrive.
    if (!processed && oldProcessed.has(id)) input.checked = false;
    const status = row.querySelector('.job-status');
    if (status) {
      const outcome = deliveryOutcomes[id];
      const openedFast = outcome && outcome.mode === 'fast' && outcome.status === 'chat_opened';
      const uncertainFast = outcome && outcome.mode === 'fast' && outcome.status === 'contact_unconfirmed';
      status.textContent = processed ? (openedFast ? '已进入聊天（网站招呼请核对）' : '已投递') : uncertain ? (uncertainFast ? '建联结果待确认，请先核对聊天记录' : '发送结果待确认，请先核对聊天记录') : '';
      status.hidden = !status.textContent;
    }
  });
}
chrome.runtime.onMessage.addListener(message => {
  messageRevision++;
  if (message.type === 'LOG') addLog(message.text, message.level);
  if (message.type === 'PROGRESS') {
    $('progText').textContent = (message.label ? message.label + ' ' : '') + message.cur + '/' + message.total;
    if (phase === 'collecting') { collectedTotal = message.cur; $('collectedCount').textContent = message.cur; }
    if (phase === 'screening') { collectedTotal = message.total; $('collectedCount').textContent = message.total; }
  }
  if (message.type === 'PHASE') applyState(message);
  if (message.type === 'SCREENED') { updateJobStatuses(message); renderReview(message.screened); switchTab('work'); }
  if (message.type === 'DONE') {
    // Modern workers send their terminal PHASE first; do not erase its failure reason.
    if (ACTIVE_PHASES.includes(phase)) applyState({ ...message, phase: message.phase || 'done', paused: false });
    else updateJobStatuses(message);
    $('progText').textContent = ''; updateSelection();
  }
});
function addLog(text, level) {
  const row = document.createElement('div'); row.className = 'log-item ' + (['info', 'success', 'error', 'warn'].includes(level) ? level : 'info');
  const time = document.createElement('span'); time.className = 'log-time'; time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const message = document.createElement('span'); message.className = 'log-message'; message.textContent = String(text ?? '');
  row.append(time, message); $('log').append(row); $('log').scrollTop = $('log').scrollHeight;
}
async function init() {
  switchTab('work');
  try {
    const data = await chrome.storage.local.get(CFG_FIELDS.concat(['resumeImage', 'sendResumeImage']));
    CFG_FIELDS.forEach(field => { if (data[field] !== undefined) $(field).value = data[field]; });
    $('sendResumeImage').checked = data.sendResumeImage === undefined ? !!data.resumeImage : data.sendResumeImage === true;
    updateProvider();
    if ($('greetingMode').value !== 'fixed') $('greetingMode').value = 'ai';
    if (data.resumeImage) showImg(data.resumeImage);
    updateDeliveryMode();
    const revision = messageRevision;
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    // Live events take precedence if received while the snapshot was loading.
    if (state && revision === messageRevision) {
      const snapshot = state.state || state;
      applyState({ ...snapshot, phase: snapshot.phase || 'idle' });
      if (Array.isArray(snapshot.screened) && snapshot.screened.length) renderReview(snapshot.screened);
    }
    configLoaded = true; $('saveCfg').disabled = false; updateSummary(); setRunning(running);
  } catch (error) {
    $('readyText').textContent = '加载失败'; toast('读取配置失败，请重新打开侧栏。'); addLog('读取配置失败：' + error.message, 'error');
  }
}
init();
