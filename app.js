'use strict';

const APP_VERSION = '1.0.0';
const DB_NAME = 'LearningProgressManager';
const DB_VERSION = 1;
const TOPICS_STORE = 'topics';
const BACKUPS_STORE = 'backups';
const MAX_JSON_BYTES = 1024 * 1024;
let dbPromise;
let verifiedPayload = null;
let loadedTopicId = null;
let currentTopicList = [];

const $ = (id) => document.getElementById(id);

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TOPICS_STORE)) {
        const store = db.createObjectStore(TOPICS_STORE, { keyPath: 'topicId' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(BACKUPS_STORE)) {
        const store = db.createObjectStore(BACKUPS_STORE, { keyPath: 'backupId' });
        store.createIndex('topicId', 'topicId', { unique: false });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error('تعذر فتح قاعدة البيانات المحلية.'));
    request.onblocked = () => reject(new Error('قاعدة البيانات مشغولة في تبويب آخر. أغلق النسخ الأخرى من التطبيق ثم أعد المحاولة.'));
  });
  return dbPromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('تعذر تنفيذ عملية قاعدة البيانات.'));
  });
}

async function getAllTopics() {
  const db = await openDatabase();
  const tx = db.transaction(TOPICS_STORE, 'readonly');
  return requestResult(tx.objectStore(TOPICS_STORE).getAll());
}

async function getTopic(topicId) {
  const db = await openDatabase();
  const tx = db.transaction(TOPICS_STORE, 'readonly');
  return requestResult(tx.objectStore(TOPICS_STORE).get(topicId));
}

function cleanText(value) {
  return String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
}

function canonicalPart(value) {
  return cleanText(value).toLocaleLowerCase('und');
}

function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

async function digest(text) {
  const bytes = new TextEncoder().encode(text);
  if (globalThis.crypto && crypto.subtle && globalThis.isSecureContext) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback for older browsers; collisions are checked against full topic metadata on load.
  let h1 = 0x811c9dc5;
  for (const byte of bytes) { h1 ^= byte; h1 = Math.imul(h1, 0x01000193); }
  return 'fallback_' + (h1 >>> 0).toString(16).padStart(8, '0') + '_' + bytes.length.toString(16);
}

async function makeTopicId(subject, track, topic) {
  const key = [subject, track, topic].map(canonicalPart).join('\u001f');
  return 'topic_' + (await digest('LPM_TOPIC_V1\u001f' + key));
}

function parseJsonInput(raw) {
  let text = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('الصق بيانات JSON أولًا.');
  if (new TextEncoder().encode(text).length > MAX_JSON_BYTES) throw new Error('حجم البيانات أكبر من 1 MB. اطلب من Gemini سجلًا منظمًا أقصر أو قسّم الموضوع.');
  try { return JSON.parse(text); } catch (_) { /* Try common code-fence wrappers below. */ }
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch (_) { /* continue */ }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(text.slice(first, last + 1)); } catch (_) { /* continue */ }
  }
  throw new Error('لم أستطع قراءة JSON. انسخ الكائن كاملًا من أول { إلى آخر } دون نص إضافي.');
}

function requireString(obj, key, label, max = 20000) {
  const value = obj && obj[key];
  if (typeof value !== 'string' || !cleanText(value)) throw new Error(`الحقل «${label}» مفقود أو ليس نصًا.`);
  if (value.length > max) throw new Error(`الحقل «${label}» أطول من الحد المسموح.`);
  return value;
}

function requireArray(obj, key, label, max = 300) {
  const value = obj && obj[key];
  if (!Array.isArray(value)) throw new Error(`الحقل «${label}» يجب أن يكون قائمة (Array).`);
  if (value.length > max) throw new Error(`قائمة «${label}» طويلة أكثر من اللازم.`);
  return value;
}

function requireStringArray(obj, key, label, max = 300) {
  const values = requireArray(obj, key, label, max);
  if (values.some((item) => typeof item !== 'string')) throw new Error(`كل عناصر «${label}» يجب أن تكون نصوصًا.`);
  return values;
}

function validatePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('بنية JSON يجب أن تكون كائنًا رئيسيًا.');
  if (data.schema_version !== 1) throw new Error('إصدار التنسيق غير مدعوم. المطلوب schema_version = 1.');
  if (data.record_type !== 'learning_progress_session') throw new Error('نوع السجل غير صحيح. المطلوب record_type = learning_progress_session.');

  const subject = cleanText(requireString(data, 'subject', 'المادة', 120));
  const track = cleanText(requireString(data, 'track', 'المسار', 160));
  const topic = cleanText(requireString(data, 'topic', 'الموضوع', 180));
  const topicDescription = typeof data.topic_description === 'string' ? data.topic_description.slice(0, 3000) : '';

  const state = data.current_state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('current_state مفقود أو ليس كائنًا.');
  requireString(state, 'curriculum_position', 'موضع المنهج', 5000);
  requireString(state, 'assessment_summary', 'ملخص التقييم', 5000);
  requireString(state, 'next_step', 'الخطوة التالية', 3000);
  const allowedMastery = ['not_demonstrated', 'in_progress', 'provisional_mastery', 'retention_confirmed'];
  if (!allowedMastery.includes(state.mastery_status)) throw new Error('mastery_status غير صحيح. استخدم إحدى القيم الأربع الموجودة في تعليمات Gemini.');
  const objectives = requireArray(state, 'learning_objectives', 'أهداف التعلم', 200);
  if (objectives.length === 0) throw new Error('يجب أن يحتوي current_state.learning_objectives على هدف واحد على الأقل.');
  const allowedPriority = ['critical', 'supporting'];
  const allowedLevels = ['not_demonstrated', 'emerging', 'competent', 'independent'];
  objectives.forEach((obj, i) => {
    if (!obj || typeof obj !== 'object') throw new Error(`هدف التعلم رقم ${i + 1} غير صحيح.`);
    requireString(obj, 'objective', `وصف الهدف ${i + 1}`, 1000);
    if (!allowedPriority.includes(obj.priority)) throw new Error(`أولوية الهدف ${i + 1} غير صحيحة.`);
    if (!allowedLevels.includes(obj.mastery)) throw new Error(`مستوى إتقان الهدف ${i + 1} غير صحيح.`);
    requireStringArray(obj, 'evidence', `أدلة الهدف ${i + 1}`, 50);
  });
  ['completed_items', 'incomplete_items', 'strengths', 'weaknesses'].forEach((key) => requireStringArray(state, key, key, 200));
  const errors = requireArray(state, 'error_log', 'سجل الأخطاء', 300);
  errors.forEach((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`عنصر الخطأ رقم ${i + 1} غير صحيح.`);
    requireString(item, 'error', `وصف الخطأ ${i + 1}`, 1500);
    requireString(item, 'cause', `سبب الخطأ ${i + 1}`, 1500);
    requireString(item, 'correction', `تصحيح الخطأ ${i + 1}`, 1500);
    if (!['open', 'improving', 'resolved'].includes(item.status)) throw new Error(`حالة الخطأ رقم ${i + 1} غير صحيحة.`);
  });
  if (!Object.prototype.hasOwnProperty.call(state, 'next_review') || (state.next_review !== null && typeof state.next_review !== 'string')) throw new Error('next_review يجب أن يكون موجودًا كنص أو null.');

  const session = data.session_record;
  if (!session || typeof session !== 'object' || Array.isArray(session)) throw new Error('session_record مفقود أو ليس كائنًا.');
  requireString(session, 'summary', 'ملخص الجلسة', 5000);
  requireString(session, 'next_step', 'الخطوة التالية للجلسة', 3000);
  requireStringArray(session, 'activities', 'أنشطة الجلسة', 100);
  requireStringArray(session, 'new_errors', 'الأخطاء الجديدة', 100);
  requireStringArray(session, 'evidence', 'أدلة التقدم', 100);
  const assessment = session.assessment;
  if (!assessment || typeof assessment !== 'object' || Array.isArray(assessment)) throw new Error('session_record.assessment مفقود.');
  requireString(assessment, 'type', 'نوع التقييم', 500);
  requireString(assessment, 'result', 'نتيجة التقييم', 1000);
  requireString(assessment, 'notes', 'ملاحظات التقييم', 3000);

  if (state.mastery_status === 'provisional_mastery') {
    const critical = objectives.filter((obj) => obj.priority === 'critical');
    const supporting = objectives.filter((obj) => obj.priority === 'supporting');
    if (!critical.length || critical.some((obj) => obj.mastery !== 'independent') || supporting.some((obj) => !['competent', 'independent'].includes(obj.mastery))) {
      throw new Error('لا يمكن اعتماد الإتقان المبدئي: يجب أن تكون كل الأهداف الحرجة مستقلة، والأهداف المساندة كفؤة على الأقل.');
    }
  }
  return {subject, track, topic, topicDescription, currentState: data.current_state, sessionRecord: data.session_record};
}


function carryForwardProtectedState(previousState, incomingState) {
  // Keep historical objectives and error records even if Gemini accidentally omits them.
  // New evidence for the same objective/error replaces the older state.
  const mergeByText = (oldItems, newItems, keyName) => {
    const map = new Map();
    [...(Array.isArray(oldItems) ? oldItems : []), ...(Array.isArray(newItems) ? newItems : [])].forEach((item) => {
      const key = canonicalPart(item && item[keyName]);
      if (key) map.set(key, item);
    });
    return Array.from(map.values());
  };
  // String lists use their own value as the key.
  const mergeStrings = (oldItems, newItems) => {
    const map = new Map();
    [...(Array.isArray(oldItems) ? oldItems : []), ...(Array.isArray(newItems) ? newItems : [])].forEach((item) => {
      const key = canonicalPart(item);
      if (key) map.set(key, cleanText(item));
    });
    return Array.from(map.values());
  };
  const completedItems = mergeStrings(previousState.completed_items, incomingState.completed_items);
  const completedKeys = new Set(completedItems.map(canonicalPart));
  const incompleteItems = mergeStrings(previousState.incomplete_items, incomingState.incomplete_items).filter((item) => !completedKeys.has(canonicalPart(item)));
  return {
    ...incomingState,
    learning_objectives: mergeByText(previousState.learning_objectives, incomingState.learning_objectives, 'objective'),
    error_log: mergeByText(previousState.error_log, incomingState.error_log, 'error'),
    completed_items: completedItems,
    incomplete_items: incompleteItems,
    strengths: mergeStrings(previousState.strengths, incomingState.strengths)
  };
}

function localIsoDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('ar-EG', {year:'numeric', month:'short', day:'numeric'}).format(d);
}

function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('ar-EG', {year:'numeric', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}).format(d);
}

function showMessage(id, text, type = 'info') {
  const el = $(id);
  el.className = `message-box ${type}`;
  el.textContent = text;
}
function hideMessage(id) { $(id).classList.add('hidden'); }

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function masteryLabel(value) {
  return ({not_demonstrated:'لم يُثبت بعد',in_progress:'قيد التعلم',provisional_mastery:'إتقان مبدئي',retention_confirmed:'ثبات مؤكد'})[value] || value || 'غير محدد';
}

async function validateForPreview() {
  hideMessage('saveMessage');
  $('previewCard').classList.add('hidden');
  verifiedPayload = null;
  try {
    const raw = $('jsonInput').value;
    const data = parseJsonInput(raw);
    const normalized = validatePayload(data);
    const topicId = await makeTopicId(normalized.subject, normalized.track, normalized.topic);
    const sessionFingerprint = await digest('LPM_SESSION_V1\u001f' + stableStringify(normalized.sessionRecord));
    const existing = await getTopic(topicId);
    if (existing && (canonicalPart(existing.subject) !== canonicalPart(normalized.subject) || canonicalPart(existing.track) !== canonicalPart(normalized.track) || canonicalPart(existing.topic) !== canonicalPart(normalized.topic))) {
      throw new Error('تعارض غير متوقع في معرّف الموضوع. لم يتم الحفظ لحماية السجلات الموجودة.');
    }
    if (existing && existing.sessions.some((item) => item.fingerprint === sessionFingerprint)) {
      throw new Error('هذه الجلسة موجودة بالفعل في سجل هذا الموضوع. لم يتم حفظ نسخة مكررة.');
    }
    verifiedPayload = {rawHash: await digest(raw.trim()), normalized, topicId, sessionFingerprint, existing};
    const entries = [
      ['المادة', normalized.subject],
      ['المسار', normalized.track],
      ['الموضوع', normalized.topic],
      ['حالة الإتقان الحالية', masteryLabel(normalized.currentState.mastery_status)],
      ['عدد الجلسات بعد الحفظ', String((existing?.sessions.length || 0) + 1)],
      ['نوع العملية', existing ? 'تحديث سجل موجود' : 'إنشاء سجل موضوع جديد']
    ];
    $('previewDetails').innerHTML = entries.map(([k,v]) => `<div class="preview-item"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`).join('');
    $('previewNote').textContent = existing
      ? 'سيتم حفظ نسخة داخلية من الحالة السابقة، ثم تحديث الحالة الحالية وإضافة الجلسة الجديدة إلى التاريخ. لن تُحذف الجلسات القديمة.'
      : 'سيُنشأ سجل مستقل لهذا الموضوع. معرّف الموضوع يُنشأ داخل التطبيق من المادة والمسار والموضوع، وليس من تخمين Gemini.';
    $('previewCard').classList.remove('hidden');
    $('inputStatus').textContent = 'تم التحقق من البنية والحقول وهوية الموضوع';
    $('inputStatus').style.color = '#20745b';
  } catch (error) {
    $('inputStatus').textContent = 'فشل الفحص';
    $('inputStatus').style.color = '#a43d3d';
    showMessage('saveMessage', error.message || 'تعذر التحقق من البيانات.', 'error');
  }
}

async function commitVerifiedPayload() {
  if (!verifiedPayload) return;
  const button = $('confirmSaveBtn');
  button.disabled = true;
  button.textContent = 'جارٍ الحفظ والتحقق…';
  try {
    const currentRawHash = await digest($('jsonInput').value.trim());
    if (currentRawHash !== verifiedPayload.rawHash) throw new Error('تم تعديل JSON بعد الفحص. أعد فحص البيانات قبل الحفظ.');
    const {normalized, topicId, sessionFingerprint} = verifiedPayload;
    const db = await openDatabase();
    const tx = db.transaction([TOPICS_STORE, BACKUPS_STORE], 'readwrite');
    const topicStore = tx.objectStore(TOPICS_STORE);
    const backupStore = tx.objectStore(BACKUPS_STORE);
    const existing = await requestResult(topicStore.get(topicId));
    if (existing && (canonicalPart(existing.subject) !== canonicalPart(normalized.subject) || canonicalPart(existing.track) !== canonicalPart(normalized.track) || canonicalPart(existing.topic) !== canonicalPart(normalized.topic))) {
      tx.abort();
      throw new Error('تعارض غير متوقع في معرّف الموضوع. تم إلغاء الحفظ لحماية السجلات الموجودة.');
    }
    if (existing && existing.sessions.some((item) => item.fingerprint === sessionFingerprint)) {
      tx.abort();
      throw new Error('الجلسة تم حفظها بالفعل من قبل. لم تتم إضافة نسخة مكررة.');
    }
    const now = new Date().toISOString();
    if (existing) {
      const snapshot = JSON.parse(JSON.stringify(existing));
      backupStore.put({
        backupId: `${topicId}__${Date.now()}__${Math.random().toString(36).slice(2,7)}`,
        topicId,
        createdAt: now,
        snapshot
      });
      const allBackups = await requestResult(backupStore.index('topicId').getAll(topicId));
      allBackups.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      allBackups.slice(15).forEach((item) => backupStore.delete(item.backupId));
    }
    const savedSession = {
      fingerprint: sessionFingerprint,
      savedAt: now,
      sessionDate: localIsoDate(),
      summary: normalized.sessionRecord.summary,
      activities: normalized.sessionRecord.activities,
      assessment: normalized.sessionRecord.assessment,
      newErrors: normalized.sessionRecord.new_errors,
      evidence: normalized.sessionRecord.evidence,
      nextStep: normalized.sessionRecord.next_step
    };
    const protectedState = existing ? carryForwardProtectedState(existing.currentState, normalized.currentState) : normalized.currentState;
    const updated = {
      topicId,
      subject: normalized.subject,
      track: normalized.track,
      topic: normalized.topic,
      topicDescription: normalized.topicDescription,
      currentState: protectedState,
      sessions: [...(existing?.sessions || []), savedSession],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      revision: (existing?.revision || 0) + 1
    };
    topicStore.put(updated);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('فشلت معاملة الحفظ.'));
      tx.onabort = () => reject(tx.error || new Error('تم إلغاء الحفظ؛ لم يتم اعتماد أي تغيير.'));
    });
    const confirmed = await getTopic(topicId);
    if (!confirmed || confirmed.sessions.length !== updated.sessions.length || confirmed.updatedAt !== now) {
      throw new Error('لم يستطع التطبيق تأكيد السجل بعد الكتابة. احتفظ بنص JSON وأعد المحاولة؛ لا تعتبر العملية محفوظة.');
    }
    $('jsonInput').value = '';
    $('previewCard').classList.add('hidden');
    verifiedPayload = null;
    $('inputStatus').textContent = 'تم الحفظ والتحقق بنجاح';
    $('inputStatus').style.color = '#20745b';
    showMessage('saveMessage', `تم حفظ جلسة ${confirmed.sessions.length} في سجل «${confirmed.topic}». تمت إعادة قراءة السجل بعد الحفظ للتأكد من نجاح العملية.`, 'success');
    await refreshAll(confirmed.topicId);
  } catch (error) {
    showMessage('saveMessage', error.message || 'حدث خطأ أثناء الحفظ. احتفظ بنص JSON ولا تغلق الصفحة حتى تعالج المشكلة.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'تأكيد الحفظ';
  }
}

function buildResumePacket(record, includeAll) {
  const sessions = includeAll ? record.sessions : record.sessions.slice(-5);
  return {
    packet_type: 'learning_resume_packet',
    packet_version: 1,
    instruction: 'استأنف التدريس باستخدام نظام التعلم الذي زودك به المستخدم. هذا سجل تقدم محفوظ من التطبيق ويُعد مرجعًا للحالة السابقة. لا تدّعِ أن المستخدم أتقن شيئًا إلا وفق الأدلة والمستويات الواردة. راجع الخطوة التالية والمراجعات المستحقة والأخطاء المفتوحة. ابدأ بتأكيد مختصر لموضع التوقف، ثم تابع دون إعادة شرح ما أتقنه المستخدم إلا عند الحاجة. إذا وجدت تعارضًا أو بيانات ناقصة فاسأل بدل التخمين. هذه الحزمة لا تعني أن جلسة جديدة قد حُفظت بعد؛ لا تُحدّث السجل إلا عند أمر END SESSION.',
    record: {
      subject: record.subject,
      track: record.track,
      topic: record.topic,
      topic_id: record.topicId,
      topic_description: record.topicDescription,
      current_state: record.currentState,
      session_history_included: sessions.length,
      total_sessions_in_local_archive: record.sessions.length,
      older_sessions_omitted_from_packet: Math.max(0, record.sessions.length - sessions.length),
      sessions
    },
    next_command: 'START SESSION'
  };
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* use manual fallback below */ }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, area.value.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
  area.remove();
  if (!ok) throw new Error('تعذر النسخ التلقائي في هذا المتصفح. حدّد النص الظاهر وانسخه يدويًا.');
  return true;
}

async function renderLoadedRecord(record) {
  const state = record.currentState;
  const objectiveCount = state.learning_objectives.length;
  const openErrors = state.error_log.filter((e) => e.status !== 'resolved').length;
  const db = await openDatabase();
  const tx = db.transaction(BACKUPS_STORE, 'readonly');
  const backups = await requestResult(tx.objectStore(BACKUPS_STORE).index('topicId').getAll(record.topicId));
  backups.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const restoreControls = backups.length ? `
    <details class="snapshot-details">
      <summary>استعادة حالة سابقة (${backups.length})</summary>
      <p class="record-meta">تستعيد الحالة التعليمية فقط؛ تاريخ الجلسات الحالي سيظل محفوظًا.</p>
      <select id="snapshotSelect" class="select-field">
        ${backups.map((b,i) => `<option value="${escapeHtml(b.backupId)}">${i+1}. ${escapeHtml(formatDateTime(b.createdAt))} · ${Number(b.snapshot?.sessions?.length || 0)} جلسة</option>`).join('')}
      </select>
      <button class="btn btn-secondary snapshot-restore-btn" id="restoreSnapshotBtn" type="button">استعادة الحالة المختارة</button>
    </details>` : '<p class="record-meta">لا توجد نسخ سابقة لهذا الموضوع حتى الآن.</p>';
  $('loadedRecord').innerHTML = `
    <h3>${escapeHtml(record.topic)}</h3>
    <p>${escapeHtml(record.subject)} / ${escapeHtml(record.track)}</p>
    <p><b>الإتقان:</b> ${escapeHtml(masteryLabel(state.mastery_status))}</p>
    <p><b>موضع المنهج:</b> ${escapeHtml(state.curriculum_position)}</p>
    <p><b>أهداف التعلم المسجلة:</b> ${objectiveCount} &nbsp; <b>أخطاء تحتاج متابعة:</b> ${openErrors}</p>
    <p><b>الخطوة التالية:</b> ${escapeHtml(state.next_step)}</p>
    <p class="record-meta">${record.sessions.length} جلسة محفوظة · آخر تحديث ${escapeHtml(formatDateTime(record.updatedAt))}</p>
    <p class="topic-path ltr">${escapeHtml(record.topicId)}</p>
    ${restoreControls}`;
  $('loadedRecord').classList.remove('hidden');
  const restoreButton = $('restoreSnapshotBtn');
  if (restoreButton) restoreButton.addEventListener('click', () => restorePreviousState(record.topicId));
}

async function restorePreviousState(topicId) {
  const backupId = $('snapshotSelect')?.value;
  if (!backupId) return;
  const confirmed = window.confirm('سيتم استبدال الحالة التعليمية الحالية بالنسخة المختارة. ستظل جميع الجلسات محفوظة، وسيُنشأ أيضًا احتياط للحالة الحالية. هل تريد المتابعة؟');
  if (!confirmed) return;
  try {
    const db = await openDatabase();
    const tx = db.transaction([TOPICS_STORE, BACKUPS_STORE], 'readwrite');
    const topicStore = tx.objectStore(TOPICS_STORE);
    const backupStore = tx.objectStore(BACKUPS_STORE);
    const current = await requestResult(topicStore.get(topicId));
    const backup = await requestResult(backupStore.get(backupId));
    if (!current || !backup || backup.topicId !== topicId || !backup.snapshot?.currentState) {
      tx.abort();
      throw new Error('تعذر العثور على النسخة السابقة أو أنها غير صالحة.');
    }
    const now = new Date().toISOString();
    backupStore.put({
      backupId: `${topicId}__pre_restore__${Date.now()}__${Math.random().toString(36).slice(2,6)}`,
      topicId,
      createdAt: now,
      snapshot: JSON.parse(JSON.stringify(current))
    });
    const allBackups = await requestResult(backupStore.index('topicId').getAll(topicId));
    allBackups.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    allBackups.slice(15).forEach((item) => backupStore.delete(item.backupId));
    topicStore.put({
      ...current,
      currentState: backup.snapshot.currentState,
      topicDescription: backup.snapshot.topicDescription || current.topicDescription,
      updatedAt: now,
      revision: (current.revision || 1) + 1
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('تعذرت استعادة الحالة.'));
      tx.onabort = () => reject(tx.error || new Error('تم إلغاء الاستعادة.'));
    });
    const restored = await getTopic(topicId);
    if (!restored || restored.updatedAt !== now) throw new Error('لم يتم تأكيد الاستعادة بعد الكتابة.');
    await renderLoadedRecord(restored);
    await refreshAll(topicId);
    showMessage('resumeMessage', 'تمت استعادة الحالة التعليمية السابقة. لم يتم حذف أي جلسة من التاريخ.', 'success');
  } catch (error) {
    showMessage('resumeMessage', error.message || 'تعذرت استعادة النسخة السابقة.', 'error');
  }
}

async function loadSelectedTopic() {
  hideMessage('resumeMessage');
  const id = $('topicSelect').value;
  if (!id) {
    showMessage('resumeMessage', 'اختر موضوعًا محفوظًا أولًا.', 'error');
    return;
  }
  try {
    const record = await getTopic(id);
    if (!record) throw new Error('لم يتم العثور على هذا السجل. حدّث قائمة الموضوعات وحاول مرة أخرى.');
    loadedTopicId = id;
    await renderLoadedRecord(record);
    $('copyResumeBtn').disabled = false;
    showMessage('resumeMessage', 'تم تحميل السجل. اضغط «نسخ حزمة الاستئناف» والصق النص في محادثة Gemini الجديدة.', 'success');
  } catch (error) {
    showMessage('resumeMessage', error.message || 'تعذر تحميل السجل.', 'error');
  }
}

async function copyResumePacket() {
  if (!loadedTopicId) return;
  try {
    const record = await getTopic(loadedTopicId);
    if (!record) throw new Error('السجل لم يعد موجودًا. أعد تحميله.');
    const packet = buildResumePacket(record, $('includeAllHistory').checked);
    await copyText(JSON.stringify(packet, null, 2));
    showMessage('resumeMessage', 'تم نسخ حزمة الاستئناف. افتح محادثة Gemini الجديدة والصقها بعد تعليمات نظام التعلم.', 'success');
  } catch (error) {
    showMessage('resumeMessage', error.message || 'تعذر تجهيز حزمة الاستئناف.', 'error');
  }
}

function downloadJson(filename, object) {
  const blob = new Blob([JSON.stringify(object, null, 2)], {type:'application/json;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportAll() {
  try {
    const topics = await getAllTopics();
    const db = await openDatabase();
    const tx = db.transaction(BACKUPS_STORE, 'readonly');
    const backups = await requestResult(tx.objectStore(BACKUPS_STORE).getAll());
    const payload = {
      backup_type: 'learning_progress_manager_backup',
      schema_version: 1,
      app_version: APP_VERSION,
      exported_at: new Date().toISOString(),
      topic_count: topics.length,
      topics,
      internal_snapshot_count: backups.length,
      internal_snapshots: backups
    };
    downloadJson(`learning-progress-backup-${localIsoDate()}.json`, payload);
    showMessage('backupMessage', `تم تجهيز النسخة الاحتياطية التي تضم ${topics.length} موضوعًا. تحقق من ظهور الملف في مجلد التنزيلات.`, 'success');
  } catch (error) {
    showMessage('backupMessage', error.message || 'تعذر إنشاء النسخة الاحتياطية.', 'error');
  }
}

function validateImportedRecord(record) {
  if (!record || typeof record !== 'object') throw new Error('يوجد سجل موضوع غير صحيح داخل ملف النسخة الاحتياطية.');
  const subject = cleanText(record.subject);
  const track = cleanText(record.track);
  const topic = cleanText(record.topic);
  if (!subject || !track || !topic || !record.currentState || !Array.isArray(record.sessions)) throw new Error('وجدت حقولًا أساسية ناقصة في أحد السجلات.');
  return {subject, track, topic};
}

async function importBackupFile(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) throw new Error('حجم النسخة الاحتياطية أكبر من 20 MB.');
  const parsed = JSON.parse(await file.text());
  if (!parsed || parsed.schema_version !== 1) throw new Error('صيغة الملف غير مدعومة. اختر نسخة صادرة من مدير تقدم التعلم.');
  let sourceTopics;
  let sourceSnapshots;
  if (parsed.backup_type === 'learning_progress_manager_backup' && Array.isArray(parsed.topics)) {
    sourceTopics = parsed.topics;
    sourceSnapshots = Array.isArray(parsed.internal_snapshots) ? parsed.internal_snapshots : [];
  } else if (parsed.backup_type === 'learning_progress_manager_topic' && parsed.topic) {
    sourceTopics = [parsed.topic];
    sourceSnapshots = [];
  } else {
    throw new Error('صيغة الملف غير مدعومة. اختر نسخة كاملة أو ملف موضوع صادرًا من التطبيق.');
  }
  if (sourceTopics.length > 5000) throw new Error('النسخة تحتوي على عدد سجلات يتجاوز الحد الوقائي.');
  const prepared = [];
  for (const incoming of sourceTopics) {
    const names = validateImportedRecord(incoming);
    const id = await makeTopicId(names.subject, names.track, names.topic);
    prepared.push({...incoming, topicId:id, subject:names.subject, track:names.track, topic:names.topic});
  }
  const snapshots = sourceSnapshots;
  if (snapshots.length > 10000) throw new Error('عدد النسخ الداخلية في الملف يتجاوز الحد الوقائي.');
  const preparedSnapshots = [];
  for (const oldSnapshot of snapshots) {
    if (!oldSnapshot || !oldSnapshot.snapshot || !oldSnapshot.snapshot.topicId) continue;
    const original = oldSnapshot.snapshot;
    const snapshotTopicId = await makeTopicId(original.subject, original.track, original.topic);
    if (snapshotTopicId === original.topicId) preparedSnapshots.push({topicId:snapshotTopicId, createdAt:oldSnapshot.createdAt || new Date().toISOString(), snapshot:original});
  }
  const db = await openDatabase();
  const tx = db.transaction([TOPICS_STORE, BACKUPS_STORE], 'readwrite');
  const topicStore = tx.objectStore(TOPICS_STORE);
  const backupStore = tx.objectStore(BACKUPS_STORE);
  let added = 0;
  let merged = 0;
  for (const incoming of prepared) {
    const local = await requestResult(topicStore.get(incoming.topicId));
    if (!local) {
      topicStore.put({...incoming, createdAt: incoming.createdAt || new Date().toISOString(), updatedAt: incoming.updatedAt || new Date().toISOString()});
      added++;
      continue;
    }
    backupStore.put({backupId:`${local.topicId}__import__${Date.now()}__${Math.random().toString(36).slice(2,6)}`,topicId:local.topicId,createdAt:new Date().toISOString(),snapshot:JSON.parse(JSON.stringify(local))});
    const map = new Map();
    [...(local.sessions || []), ...(incoming.sessions || [])].forEach((s) => {
      if (s && s.fingerprint) map.set(s.fingerprint, s);
    });
    const sessions = Array.from(map.values()).sort((a,b) => String(a.savedAt || '').localeCompare(String(b.savedAt || '')));
    const incomingIsNewer = String(incoming.updatedAt || '') > String(local.updatedAt || '');
    const chosenState = incomingIsNewer ? incoming.currentState : local.currentState;
    const chosenDescription = incomingIsNewer ? (incoming.topicDescription || local.topicDescription) : (local.topicDescription || incoming.topicDescription);
    topicStore.put({
      ...local,
      currentState: chosenState,
      topicDescription: chosenDescription,
      sessions,
      createdAt: [local.createdAt, incoming.createdAt].filter(Boolean).sort()[0] || local.createdAt,
      updatedAt: incomingIsNewer ? incoming.updatedAt : local.updatedAt,
      revision: Math.max(local.revision || 1, incoming.revision || 1) + 1
    });
    merged++;
  }
  for (const oldSnapshot of preparedSnapshots) {
    backupStore.put({
      backupId: `imported__${Date.now()}__${Math.random().toString(36).slice(2,8)}`,
      topicId: oldSnapshot.topicId,
      createdAt: oldSnapshot.createdAt,
      snapshot: oldSnapshot.snapshot
    });
  }
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('فشل استيراد النسخة.'));
    tx.onabort = () => reject(tx.error || new Error('تم إلغاء الاستيراد؛ لم تُعتمد المعاملة.'));
  });
  await refreshAll();
  showMessage('backupMessage', `اكتمل الدمج: ${added} موضوع جديد، و${merged} موضوع تم دمج جلساته. لم تُحذف السجلات المحلية الموجودة.`, 'success');
}

async function exportTopic(topicId) {
  const record = await getTopic(topicId);
  if (!record) throw new Error('تعذر العثور على الموضوع لتصديره.');
  const object = {backup_type:'learning_progress_manager_topic', schema_version:1, exported_at:new Date().toISOString(), topic:record};
  const safe = `${record.subject}-${record.track}-${record.topic}`.replace(/[^\p{L}\p{N}-]+/gu,'_').slice(0,90);
  downloadJson(`learning-topic-${safe || 'record'}.json`, object);
}

function renderRecords(records, search = '') {
  const query = canonicalPart(search);
  const filtered = records.filter((r) => [r.subject,r.track,r.topic].some((v) => canonicalPart(v).includes(query)));
  if (!filtered.length) {
    $('recordsList').innerHTML = `<div class="empty-state">${records.length ? 'لا توجد نتائج مطابقة.' : 'لا توجد سجلات بعد. احفظ أول جلسة من قسم «حفظ جلسة».'}</div>`;
    return;
  }
  $('recordsList').innerHTML = filtered.map((r) => `
    <article class="record-card">
      <div class="record-card-main"><h4>${escapeHtml(r.topic)}</h4><p>${escapeHtml(r.subject)} / ${escapeHtml(r.track)} · آخر تحديث ${escapeHtml(formatDate(r.updatedAt))}</p></div>
      <span class="record-count">${r.sessions.length} جلسة</span>
      <button class="btn btn-outline record-export" data-export="${escapeHtml(r.topicId)}" type="button">تصدير</button>
    </article>`).join('');
  document.querySelectorAll('[data-export]').forEach((button) => {
    button.addEventListener('click', async () => {
      try { await exportTopic(button.dataset.export); showMessage('backupMessage','تم تصدير سجل الموضوع المحدد.','success'); }
      catch (error) { showMessage('backupMessage',error.message,'error'); }
    });
  });
}

async function refreshAll(preselectId = null) {
  const records = await getAllTopics();
  records.sort((a,b) => canonicalPart(a.subject).localeCompare(canonicalPart(b.subject)) || canonicalPart(a.track).localeCompare(canonicalPart(b.track)) || canonicalPart(a.topic).localeCompare(canonicalPart(b.topic)));
  currentTopicList = records;
  const sessions = records.reduce((sum,r) => sum + (r.sessions?.length || 0), 0);
  $('topicCount').textContent = records.length.toLocaleString('en-US');
  $('sessionCount').textContent = sessions.toLocaleString('en-US');
  const latest = records.map((r) => r.updatedAt).filter(Boolean).sort().at(-1);
  $('lastUpdate').textContent = latest ? formatDate(latest) : '—';
  const selected = preselectId || $('topicSelect').value;
  $('topicSelect').innerHTML = records.length
    ? '<option value="">اختر موضوعًا…</option>' + records.map((r) => `<option value="${escapeHtml(r.topicId)}">${escapeHtml(r.subject)} / ${escapeHtml(r.track)} / ${escapeHtml(r.topic)}</option>`).join('')
    : '<option value="">لا توجد موضوعات محفوظة بعد</option>';
  if (selected && records.some((r) => r.topicId === selected)) $('topicSelect').value = selected;
  renderRecords(records, $('searchRecords').value);
}

const GEMINI_CLOSURE_PROMPT = `أضف التعليمات التالية إلى نظام التعلم لديك، والتزم بها حرفيًا عند إغلاق الجلسة:

عند كتابة المستخدم للأمر الدقيق END SESSION:
1) أوقف التدريس والتمارين فورًا، ولا تطرح سؤالًا جديدًا.
2) استخدم فقط ما ظهر في المحادثة وما أثبته المستخدم فعلًا. لا تخترع درجات أو مستوى إتقان أو أدلة.
3) أخرج كائن JSON واحدًا فقط، دون مقدمة أو خاتمة أو Markdown أو code fence. يجب أن يكون صالحًا للتحليل الآلي.
4) يجب أن يكون هذا سجلًا كاملًا للحالة الحالية للموضوع، وليس ملخص جلسة فقط. حافظ على الأهداف السابقة والأخطاء التي لم تُحل والمراجعات المقررة، وحدث ما تغير فقط بناءً على أدلة هذه المحادثة. لا تسقط معلومات قديمة لمجرد أنها لم تُذكر اليوم.
5) لا تكتب topic_id؛ التطبيق ينشئ معرّفًا ثابتًا من subject + track + topic. حافظ على أسماء المادة والمسار والموضوع نفسها في كل جلسة لاحقة، وحافظ على صياغة objective نفسها لكل هدف سابق قدر الإمكان حتى يستطيع التطبيق مطابقته. إذا كان السياق لا يحددها بثقة، اطلب من المستخدم تحديدها قبل إنتاج النسخة.
6) إذا لم يتم اختبار مهارة، اذكر أنها لم تُقيّم بدل ادعاء إتقانها. mastery_status لا يصبح provisional_mastery إلا بعد استيفاء بوابة الإتقان، ولا يصبح retention_confirmed إلا بعد اختبار احتفاظ لاحق.
7) أدرج كل حقل مطلوب. استخدم قوائم فارغة [] عند عدم وجود عناصر، ونصًا صريحًا مثل "لم يُجرَ تقييم رسمي في هذه الجلسة" حين لا يوجد تقييم. لا تحذف المفاتيح.

أخرج JSON بالشكل التالي مع استبدال القيم بما تدعمه المحادثة:
{
  "schema_version": 1,
  "record_type": "learning_progress_session",
  "subject": "اسم المادة",
  "track": "اسم المسار",
  "topic": "اسم الموضوع",
  "topic_description": "وصف مختصر اختياري",
  "current_state": {
    "curriculum_position": "أين وصل المتعلم داخل الموضوع والمنهج",
    "learning_objectives": [
      {"objective":"هدف قابل للملاحظة","priority":"critical","mastery":"not_demonstrated","evidence":[]}
    ],
    "completed_items": [],
    "incomplete_items": [],
    "strengths": [],
    "weaknesses": [],
    "error_log": [
      {"error":"وصف الخطأ","cause":"السبب المرجح المدعوم بالأدلة","correction":"التصحيح","status":"open"}
    ],
    "assessment_summary": "نتائج التقييم أو توضيح عدم إجراء تقييم",
    "mastery_status": "in_progress",
    "next_review": null,
    "next_step": "الخطوة التعليمية التالية المحددة"
  },
  "session_record": {
    "summary": "ملخص ما حدث في هذه الجلسة",
    "activities": [],
    "assessment": {"type":"نوع التقييم أو لا يوجد","result":"النتيجة أو لم يُجرَ","notes":"ملاحظات"},
    "new_errors": [],
    "evidence": [],
    "next_step": "ما ينبغي فعله في الجلسة التالية"
  }
}

القيم المسموح بها:
- mastery_status: not_demonstrated | in_progress | provisional_mastery | retention_confirmed
- learning_objectives[].priority: critical | supporting
- learning_objectives[].mastery: not_demonstrated | emerging | competent | independent
- error_log[].status: open | improving | resolved
- يجب أن يكون curriculum_position وassessment_summary وnext_step نصوصًا.
- يجب أن تكون learning_objectives قائمة فيها هدف واحد على الأقل، حتى لو كان الهدف مراجعة أو تشخيصًا.
- يجب أن تكون القوائم completed_items وincomplete_items وstrengths وweaknesses وactivities وnew_errors وevidence قوائم نصوص (Strings) دائمًا، ولو فارغة. أما error_log فقائمة كائنات منظمة.
- يجب أن يحتوي كل هدف على objective وpriority وmastery وevidence، ويجب أن تكون evidence قائمة نصوص.
- يجب أن يحتوي كل خطأ على error وcause وcorrection وstatus.
- يجب أن تحتوي assessment على type وresult وnotes.

لا تستخدم تاريخًا أو درجة أو دليلًا غير معروف. لا تخلط موضوعين مختلفين في سجل واحد.`;

async function copyGeminiPrompt() {
  try {
    await copyText(GEMINI_CLOSURE_PROMPT);
    showMessage('backupMessage','تم نسخ تعليمات إغلاق الجلسة. أضفها مرة واحدة إلى تعليمات Gem أو نظام التعلم في Gemini.','success');
  } catch (error) { showMessage('backupMessage',error.message,'error'); }
}

function switchTab(target) {
  document.querySelectorAll('.tab').forEach((button) => button.classList.toggle('active', button.dataset.tab === target));
  document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === target));
}

async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) {
      const already = await navigator.storage.persisted();
      const granted = already || await navigator.storage.persist();
      $('connectionText').textContent = granted ? 'محفوظ محليًا' : 'تخزين محلي';
      $('connectionStatus').title = granted ? 'طلب الاحتفاظ ببيانات التطبيق تمت الموافقة عليه.' : 'المتصفح لم يمنح ضمان الاحتفاظ الدائم. صدّر نسخًا احتياطية بانتظام.';
    }
  } catch (_) { $('connectionText').textContent = 'تخزين محلي'; }
}

function updateOnlineStatus() {
  const online = navigator.onLine;
  $('connectionText').textContent = online ? ($('connectionText').textContent.includes('محفوظ') ? 'محفوظ محليًا' : 'جاهز') : 'دون إنترنت';
  $('connectionStatus').classList.toggle('offline', !online);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js', {scope:'./'}).catch(() => {
      $('connectionStatus').title = 'تعذر تسجيل وضع العمل دون اتصال. افتح رابط التطبيق أثناء الاتصال وتحقق من HTTPS.';
    });
  }
}

function attachEvents() {
  document.querySelectorAll('.tab').forEach((button) => button.addEventListener('click', () => switchTab(button.dataset.tab)));
  $('validateBtn').addEventListener('click', validateForPreview);
  $('confirmSaveBtn').addEventListener('click', commitVerifiedPayload);
  $('jsonInput').addEventListener('input', () => {
    verifiedPayload = null;
    $('previewCard').classList.add('hidden');
    $('inputStatus').textContent = 'تم تعديل البيانات؛ أعد الفحص قبل الحفظ';
    $('inputStatus').style.color = '';
  });
  $('clearInputBtn').addEventListener('click', () => {
    $('jsonInput').value = '';
    verifiedPayload = null;
    $('previewCard').classList.add('hidden');
    hideMessage('saveMessage');
    $('inputStatus').textContent = 'لم يتم فحص البيانات بعد';
    $('inputStatus').style.color = '';
  });
  $('loadTopicBtn').addEventListener('click', loadSelectedTopic);
  $('copyResumeBtn').addEventListener('click', copyResumePacket);
  $('searchRecords').addEventListener('input', () => renderRecords(currentTopicList, $('searchRecords').value));
  $('exportAllBtn').addEventListener('click', exportAll);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (event) => {
    try { await importBackupFile(event.target.files[0]); }
    catch (error) { showMessage('backupMessage',error.message || 'تعذر استيراد النسخة.','error'); }
    finally { event.target.value = ''; }
  });
  $('copyGeminiPromptBtn').addEventListener('click', copyGeminiPrompt);
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
}

async function init() {
  attachEvents();
  updateOnlineStatus();
  registerServiceWorker();
  await openDatabase();
  await requestPersistentStorage();
  await refreshAll();
}

window.addEventListener('DOMContentLoaded', () => {
  init().catch((error) => {
    document.body.innerHTML = `<main style="max-width:600px;margin:40px auto;padding:20px;font-family:system-ui;color:#8c3636;direction:rtl"><h2>تعذر تشغيل التطبيق</h2><p>${escapeHtml(error.message || 'خطأ غير معروف')}</p><p>تأكد من فتح التطبيق في متصفح حديث وليس في وضع التصفح الخفي.</p></main>`;
  });
});
