/*
 * 試算表模式的資料存取層：CONFIG.apiUrl 有值時取代 window.Store。
 * 函式名稱和 store.js 相同，介面不用分兩套。
 * 學生用專屬連結的代碼呼叫；老師登入後用 token 呼叫。
 *
 * Apps Script 每次回應要好幾秒，所以：
 * - 上次的資料存在瀏覽器，打開時先顯示，背景再更新；有變動就發出 store 事件讓頁面重畫。
 * - 列表只拿考卷摘要（lite），題目等要看時才拿，並依版本（ver）存起來。
 * - 舊版後端不認得 light 參數、會直接給整份考卷，這時就照整份的用。
 */
(function () {
  'use strict';
  if (!window.CONFIG || !window.CONFIG.apiUrl) return;
  const Core = window.Core;
  const Local = window.Store;
  const API = window.CONFIG.apiUrl;

  /* ---------- 小工具 ---------- */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 無法儲存時略過 */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* 同上 */ } }
  let memToken = null;
  function getToken() { try { return sessionStorage.getItem('pp.teacherToken') || memToken; } catch (e) { return memToken; } }
  function setToken(t) { memToken = t; try { if (t) sessionStorage.setItem('pp.teacherToken', t); else sessionStorage.removeItem('pp.teacherToken'); } catch (e) { /* 同上 */ } }
  function getCode() { return lsGet('pp.code'); }
  const isTeacherCtx = () => /^#\/t(\/|$)/.test(location.hash || '');
  const clone = (x) => JSON.parse(JSON.stringify(x));

  let busy = 0;
  function setBusy(d) {
    busy = Math.max(0, busy + d);
    if (document.body) document.body.classList.toggle('busy', busy > 0);
  }

  // 這些動作重送可能會重複建立資料，連線失敗時不自動重試
  const NO_RETRY = ['t_addStudent', 't_addAttempts', 't_updateStudent'];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // opts.teacher：用老師 token；opts.silent：背景請求，不顯示連線中的細線
  async function call(action, payload, opts) {
    const { teacher, silent, keepalive } = opts || {};
    const body = Object.assign({ action }, payload || {});
    if (teacher) body.token = getToken(); else body.code = getCode();
    const tries = NO_RETRY.includes(action) ? 1 : 3;
    let res;
    if (!silent) setBusy(1);
    try {
      for (let i = 0; i < tries; i++) {
        try {
          const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), keepalive: !!keepalive });
          res = await r.json();
          // 伺服器同時處理太多請求時會回「忙碌中」，稍等再試
          if (res && !res.ok && res.code === 'busy' && i < tries - 1) { await wait(2000 * (i + 1)); continue; }
          break;
        } catch (e) {
          // Google 偶爾會連線失敗（尤其閒置後第一次呼叫），等一下再試
          if (i === tries - 1) {
            const err = new Error('連不上伺服器。請確認網路連線後再試一次。');
            err.code = 'network';
            throw err;
          }
          await wait(1500 * (i + 1));
        }
      }
    } finally {
      if (!silent) setBusy(-1);
    }
    if (!res.ok) {
      const err = new Error(res.error || '伺服器發生錯誤，請稍後再試。');
      err.code = res.code || '';
      if (err.code === 'auth') dropTeacher();
      throw err;
    }
    return res.data;
  }

  const emit = (type) => window.dispatchEvent(new CustomEvent('store', { detail: type }));
  // 比較兩份資料有沒有不同（伺服器時間每次都不一樣，不算）
  const sig = (d) => JSON.stringify(Object.assign({}, d, { serverTime: 0 }));
  const parse = (t) => { try { return JSON.parse(t || 'null'); } catch (e) { return null; } };
  function normalize(d) {
    d.exams.forEach((e) => { e.builtin = false; e.modified = false; });
    d.attempts.forEach((a) => { a.student = a.studentName; });
    return d;
  }

  /* ---------- 學生資料 ---------- */
  const CACHE = 'pp.cache';
  const examKey = (id) => 'pp.exam.' + id;
  let S = null;
  let sAt = 0;
  let sMut = 0; // 每次作答、交卷就加一；更新途中有變動時，拿到的舊資料不能蓋上去
  let meP = null;

  function persist() { if (S) lsSet(CACHE, JSON.stringify({ code: getCode(), at: sAt, data: S })); }
  function dropStudent() {
    S = null;
    lsDel(CACHE);
    try { Object.keys(localStorage).filter((k) => k.startsWith('pp.exam.')).forEach(lsDel); } catch (e) { /* 無法讀取時略過 */ }
  }
  function fetchMe(silent) {
    if (meP) return meP;
    const code = getCode();
    const load = async () => {
      for (;;) {
        const mut = sMut;
        const d = normalize(await call('me', { light: 1 }, { silent }));
        if (code !== getCode()) return;
        if (mut !== sMut) continue;
        const changed = S && sig(S) !== sig(d);
        S = d;
        sAt = Date.now();
        persist();
        if (S.mail === 'pending') sendMail();
        if (changed) emit('changed');
        return;
      }
    };
    meP = load().finally(() => { meP = null; });
    return meP;
  }
  // 通知老師有人交卷；寄不出去也不影響學生，下次打開網站會再試
  let mailing = false;
  function sendMail() {
    if (mailing || !S || !S.mail) return;
    mailing = true;
    S.mail = 'on';
    call('notify', {}, { silent: true, keepalive: true }).catch((e) => console.warn('通知信沒有寄出', e)).finally(() => { mailing = false; });
  }
  // 背景更新：失敗時保留手上的資料，只有連結失效才清掉
  const taking = () => (location.hash || '').startsWith('#/take/');
  function refreshMe() {
    if (meP || taking() || Date.now() - sAt < 60000) return;
    fetchMe(true).catch((e) => {
      if (taking()) return; // 作答中不動手上的資料，離開後再說
      if (e.code === 'badcode') { dropStudent(); lsDel('pp.code'); lastFail = { ok: false, reason: 'badcode' }; emit('badcode'); }
      else emit('offline');
    });
  }
  let lastFail = null;
  async function needS() {
    if (!S) {
      const c = parse(lsGet(CACHE));
      if (c && c.data && c.code === getCode()) S = c.data;
    }
    if (S) refreshMe(); else await fetchMe();
    if (!S) await fetchMe(); // 等待途中換了連結：剛才那份是別人的，重新抓
    resendDrafts();
    return S;
  }

  // 題目內容：版本相同就用存下來的
  const contents = {};
  function contentOf(e) {
    if (!e.lite) return e;
    const c = contents[e.id] || parse(lsGet(examKey(e.id)));
    if (!c || c.ver !== e.ver) return null;
    contents[e.id] = c;
    return Object.assign({}, c, { settings: e.settings, builtin: false, modified: false });
  }
  function keepContent(exam) {
    contents[exam.id] = exam;
    lsSet(examKey(exam.id), JSON.stringify(exam));
    const e = S && S.exams.find((x) => x.id === exam.id);
    if (e && e.lite) e.ver = exam.ver;
  }
  async function studentExams(ids) {
    await needS();
    const wanted = S.exams.filter((e) => ids.includes(e.id));
    const missing = wanted.filter((e) => !contentOf(e)).map((e) => e.id);
    for (let i = 0; i < missing.length; i += 10) {
      (await call('exam', { ids: missing.slice(i, i + 10) })).exams.forEach(keepContent);
    }
    return clone(S.exams.filter((e) => ids.includes(e.id)).map(contentOf).filter(Boolean).map(noteImages));
  }
  const keyCache = {};

  /* ---------- 題目圖片 ----------
   * 圖片存在試算表，要有專屬連結才拿得到。拿過的存在瀏覽器（Cache Storage），下次直接用。
   * 舊版後端沒有圖片功能、或試算表裡沒有這張圖時，改用網站上的 images/ 檔案。
   */
  const pics = {}; // 檔名 → Promise<網址或空字串>
  const picExam = {}; // 檔名 → 用到這張圖的考卷
  let picQueue = [];
  let picTimer = null;
  const picStore = () => (window.caches ? caches.open('pp-images').catch(() => null) : Promise.resolve(null));
  const picKey = (name) => location.origin + '/pp-image/' + encodeURIComponent(name) + '?v=' + encodeURIComponent(imageVer());
  const imageVer = () => ((isTeacherCtx() ? T : S) || {}).imageVer || '';
  const isOld = () => { const d = isTeacherCtx() ? T : S; return !!d && !d.api; };
  function noteImages(exam) {
    if (!exam || !exam.sections) return exam;
    Core.examImages(exam).map(Core.localImage).filter(Boolean).forEach((n) => { picExam[n] = exam.id; });
    return exam;
  }
  function toBlob(img) {
    const bin = atob(img.data);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: /^image\/(png|jpeg|webp|gif)$/.test(img.type) ? img.type : 'image/png' });
  }
  async function sendPics() {
    picTimer = null;
    const all = picQueue;
    picQueue = [];
    const groups = {};
    all.forEach((q) => { (groups[picExam[q.name]] = groups[picExam[q.name]] || []).push(q); });
    for (const [examId, list] of Object.entries(groups)) {
      for (let i = 0; i < list.length; i += 6) {
        const part = list.slice(i, i + 6);
        let got = {};
        try {
          const teacher = isTeacherCtx();
          got = (await call(teacher ? 't_image' : 'image', { examId, names: part.map((q) => q.name) }, { silent: true, teacher })).images;
        } catch (e) { console.warn('圖片下載失敗', e); }
        const box = await picStore();
        for (const q of part) {
          const img = got[q.name];
          if (!img) { q.done(''); continue; }
          const blob = toBlob(img);
          if (box) await box.put(picKey(q.name), new Response(blob)).catch(() => {});
          q.done(URL.createObjectURL(blob));
        }
      }
    }
  }
  function loadPic(name) {
    if (pics[name]) return pics[name];
    pics[name] = (async () => {
      const box = await picStore();
      const hit = box ? await box.match(picKey(name)).catch(() => null) : null;
      if (hit) return URL.createObjectURL(await hit.blob());
      return new Promise((done) => {
        picQueue.push({ name, done });
        if (!picTimer) picTimer = setTimeout(sendPics, 30);
      });
    })();
    pics[name].then((url) => { if (!url) delete pics[name]; });
    return pics[name];
  }
  // 圖片有更新時，舊的暫存全部作廢
  let picVer = null;
  function checkPics() {
    const v = imageVer();
    if (picVer === v) return;
    if (picVer !== null) Object.keys(pics).forEach((k) => delete pics[k]);
    picVer = v;
    if (lsGet('pp.imageVer') !== v) {
      lsSet('pp.imageVer', v);
      if (window.caches) caches.delete('pp-images').catch(() => {});
    }
  }

  // 作答中的答案先存在這台電腦，再分批送到試算表
  const draftKey = (id) => 'pp.draft.' + id;
  const SAVE_WAIT = 3000; // 停下來 3 秒就存
  const SAVE_MAX = 15000; // 一直作答時，最多 15 秒存一次
  const timers = {};
  const waiting = {}; // 第一筆還沒送出的時間
  const readDraft = (id) => parse(lsGet(draftKey(id)));
  function flush(id, keepalive) {
    clearTimeout(timers[id]);
    delete timers[id];
    delete waiting[id];
    const d = readDraft(id);
    if (!d) return Promise.resolve();
    return call('saveProgress', { attemptId: id, answers: d.answers, flags: d.flags, current: d.current, times: d.times }, { silent: true, keepalive }).catch((e) => {
      console.warn('暫存失敗，稍後再試', e);
      if (!timers[id] && readDraft(id)) timers[id] = setTimeout(() => flush(id), 8000);
    });
  }
  // 上次關掉網頁時可能沒送成功：重新打開後補送還留在這台電腦的答案
  let resent = false;
  function resendDrafts() {
    if (resent) return;
    resent = true;
    S.attempts.forEach((a) => {
      if (a.status !== 'in_progress' || Date.parse(a.deadline) <= Date.now() || timers[a.id] || !readDraft(a.id)) return;
      timers[a.id] = setTimeout(() => flush(a.id), 1500);
    });
  }
  const flushAll = () => Object.keys(timers).forEach((id) => flush(id, true));
  window.addEventListener('pagehide', flushAll);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });

  /* ---------- 老師資料 ---------- */
  // 老師的資料放 sessionStorage，和登入一樣，關掉分頁就清掉
  const T_CACHE = 'pp.teacherCache';
  let T = null;
  let tAt = 0;
  let tMut = 0;
  let overviewP = null;
  let answers = {}; // 含答案的考卷只留在記憶體

  function persistT() { try { sessionStorage.setItem(T_CACHE, JSON.stringify({ at: tAt, data: T })); } catch (e) { /* 放不下就不存 */ } }
  function dropTeacher() {
    setToken(null);
    T = null;
    answers = {};
    try { sessionStorage.removeItem(T_CACHE); } catch (e) { /* 同上 */ }
  }
  function adoptT(d) {
    const changed = T && sig(T) !== sig(d);
    T = d;
    tAt = Date.now();
    persistT();
    if (changed) emit('changed');
  }
  function fetchT(silent) {
    if (overviewP) return overviewP;
    const load = async () => {
      for (;;) {
        const mut = tMut;
        const token = getToken();
        const d = normalize(await call('t_overview', { light: 1 }, { teacher: true, silent }));
        if (token !== getToken()) return;
        if (mut !== tMut) continue;
        adoptT(d);
        return;
      }
    };
    overviewP = load().finally(() => { overviewP = null; });
    return overviewP;
  }
  async function ensureT(force) {
    if (!T) {
      // tAt 留 0：重新整理頁面後一定會更新一次
      try { const c = parse(sessionStorage.getItem(T_CACHE)); if (c && c.data) T = c.data; } catch (e) { /* 同上 */ }
    }
    if (!T || force) {
      if (force) tMut++; // 正在路上的舊資料作廢
      await fetchT();
    } else if (Date.now() - tAt > 15000) {
      fetchT(true).catch((e) => emit(e.code === 'auth' ? 'auth' : 'offline'));
    }
    return T;
  }
  // 改完資料後直接更新手上的這一份，不必重抓全部
  function patchT(fn) {
    tMut++;
    if (T) { fn(T); persistT(); }
  }
  function putExam(exam) {
    answers[exam.id] = exam;
    const row = exam.ver ? Object.assign(Core.examMeta(exam), { ver: exam.ver, settings: exam.settings }) : exam;
    row.builtin = false;
    row.modified = false;
    patchT((t) => {
      const i = t.exams.findIndex((e) => e.id === exam.id);
      if (i >= 0) t.exams[i] = row; else t.exams.push(row);
    });
  }
  async function teacherExams(ids, fresh) {
    await ensureT();
    const lite = T.exams.some((e) => e.lite);
    if (!lite) {
      if (fresh) await ensureT(true);
      return clone(T.exams.filter((e) => ids.includes(e.id)).map(noteImages));
    }
    const known = (e) => answers[e.id] && answers[e.id].ver === e.ver;
    const missing = T.exams.filter((e) => ids.includes(e.id) && (fresh || !known(e))).map((e) => e.id);
    if (missing.length) {
      (await call('t_exam', { ids: missing }, { teacher: true })).exams.forEach((e) => {
        answers[e.id] = e;
        const row = T.exams.find((x) => x.id === e.id);
        if (row) { row.ver = e.ver; row.settings = e.settings; }
      });
    }
    return clone(T.exams.filter((e) => ids.includes(e.id) && answers[e.id])
      .map((e) => Object.assign({}, noteImages(answers[e.id]), { settings: e.settings, builtin: false, modified: false })));
  }

  const sortAttempts = (list) => list.slice().sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));

  const Store = {
    mode: 'remote',
    features: { studentName: false, exportResults: false, resultImport: false, restoreBackup: false, clearAttempts: false, students: true, notify: true, images: true },
    // 試算表的程式還沒換成新版（作業、圖片、通知信要新版才能用）
    outdated: isOld,
    // 回傳網址，或等一下才有網址的 Promise（拿到空字串代表試算表裡沒有這張圖）
    imageSrc(src) {
      const name = Core.localImage(src);
      if (!name || !picExam[name] || isOld()) return src;
      checkPics();
      return loadPic(name).then((url) => url || src);
    },
    preloadImages(exam) { Core.examImages(noteImages(exam)).forEach((src) => Store.imageSrc(src)); },

    /* 專屬連結 */
    async enter(code) {
      const next = String(code || '').trim().toLowerCase();
      if (next !== getCode()) dropStudent();
      lsSet('pp.code', next);
      lastFail = null;
    },
    async ready() {
      if (lastFail) return lastFail;
      if (!getCode()) return { ok: false, reason: 'nocode' };
      try {
        await needS();
        return { ok: true };
      } catch (e) {
        if (e.code === 'badcode') { dropStudent(); lsDel('pp.code'); }
        return { ok: false, reason: e.code || 'error', message: e.message };
      }
    },
    async sync() { if (isTeacherCtx()) await ensureT(false); },
    studentLink(code) { return location.href.split('#')[0] + '#/s/' + code; },

    /* 學生 */
    async getStudent() { return S && S.student ? { name: S.student.name } : null; },
    async setStudent() { throw new Error('學生名字由老師設定。'); },

    /* 考卷 */
    // 列表：試算表模式下多半只有摘要，要題目請用 getExam / getExams
    async listExams() { return clone((isTeacherCtx() ? await ensureT() : await needS()).exams); },
    async hasExam(id) { return (await Store.listExams()).some((e) => e.id === id); },
    async getExams(ids) { return isTeacherCtx() ? teacherExams(ids) : studentExams(ids); },
    // opts.fresh：一定要最新的（例如要開始編輯）
    async getExam(id, opts) {
      const list = isTeacherCtx() ? await teacherExams([id], opts && opts.fresh) : await studentExams([id]);
      return list[0] || null;
    },
    async getReviewExam(id) {
      if (isTeacherCtx()) return Store.getExam(id);
      if (!(await Store.hasExam(id))) return null;
      const [exam, got] = await Promise.all([Store.getExam(id), keyCache[id] || call('examKeys', { examId: id })]);
      if (!exam) return null;
      const { keys, sources } = got;
      // 新版後端交卷後才給資料來源；舊版後端會直接放在考卷裡
      if (sources) exam.sources = sources;
      if (!keys) { exam.hasKeys = false; return exam; } // 還沒開放，下次再問一次
      keyCache[id] = got;
      Core.flatQuestions(exam).forEach(({ q }) => {
        if (keys[q.id]) { q.answer = keys[q.id].answer; q.explanation = keys[q.id].explanation; }
      });
      exam.hasKeys = true;
      return exam;
    },
    async saveExam(exam) {
      const copy = clone(exam);
      delete copy.builtin;
      delete copy.modified;
      const saved = await call('t_saveExam', { exam: copy }, { teacher: true });
      putExam(saved);
      return clone(saved);
    },
    async revertExam() {},
    async deleteExam(id) {
      await call('t_deleteExam', { id }, { teacher: true });
      patchT((t) => { t.exams = t.exams.filter((e) => e.id !== id); });
    },
    async restoreHidden() {},
    async hiddenCount() { return 0; },
    async updateSettings(id, patch) {
      const s = await call('t_settings', { id, patch }, { teacher: true });
      patchT((t) => { const e = t.exams.find((x) => x.id === id); if (e) e.settings = s; });
      return s;
    },

    /* 作答 */
    async listAttempts(filter) {
      let list;
      if (isTeacherCtx()) list = (await ensureT()).attempts;
      else list = (await needS()).attempts.map((a) => Store._withDraft(a));
      list = clone(list);
      if (filter && filter.examId) list = list.filter((a) => a.examId === filter.examId);
      if (filter && filter.status) list = list.filter((a) => a.status === filter.status);
      if (filter && filter.includeDemo === false) list = list.filter((a) => !a.demo);
      return sortAttempts(list);
    },
    _withDraft(a) {
      if (a.status !== 'in_progress') return a;
      const d = readDraft(a.id);
      return d ? Object.assign({}, a, { answers: d.answers, flags: d.flags, current: d.current, times: d.times || a.times }) : a;
    },
    async getAttempt(id) {
      const find = async () => (await Store.listAttempts()).find((a) => a.id === id) || null;
      let a = await find();
      // 剛交的卷可能還不在老師手上的資料裡，重新抓一次
      if (!a && isTeacherCtx()) { await ensureT(true); a = await find(); }
      return a;
    },
    async startAttempt(exam) {
      const e = S.exams.find((x) => x.id === exam.id);
      const have = e && contentOf(e);
      // 舊版後端不會附上最新題目，所以等背景更新完再開始
      const [a] = await Promise.all([
        call('startAttempt', { examId: exam.id, light: 1, ver: have ? have.ver : '' }),
        e && !e.lite && meP ? meP.catch(() => {}) : null,
      ]);
      if (a.exam) keepContent(a.exam);
      delete a.exam;
      a.student = a.studentName;
      sMut++;
      S.attempts = S.attempts.filter((x) => x.id !== a.id).concat([a]);
      persist();
      return clone(a);
    },
    async saveProgress(id, patch) {
      const a = S && S.attempts.find((x) => x.id === id);
      if (!a || a.status !== 'in_progress') return a || null;
      const d = Object.assign(readDraft(id) || { answers: a.answers, flags: a.flags, current: a.current }, patch, { at: Date.now() });
      lsSet(draftKey(id), JSON.stringify(d));
      waiting[id] = waiting[id] || Date.now();
      clearTimeout(timers[id]);
      timers[id] = setTimeout(() => flush(id), Math.max(0, Math.min(SAVE_WAIT, waiting[id] + SAVE_MAX - Date.now())));
      return Object.assign({}, a, d);
    },
    async submitAttempt(id, opts) {
      clearTimeout(timers[id]);
      delete timers[id];
      delete waiting[id];
      const cur = await Store.getAttempt(id);
      const done = await call('submit', { attemptId: id, answers: cur ? cur.answers : null, flags: cur ? cur.flags : null, times: cur ? cur.times : null, auto: !!(opts && opts.auto) });
      // 交卷時一起拿到解析，成績單不用再問一次伺服器
      if ('keys' in done) keyCache[done.examId] = { keys: done.keys, sources: done.sources };
      delete done.keys;
      delete done.sources;
      done.student = done.studentName;
      sMut++;
      S.attempts = S.attempts.filter((x) => x.id !== id).concat([done]);
      persist();
      lsDel(draftKey(id));
      sendMail();
      return clone(done);
    },
    async deleteAttempt(id) {
      await call('t_deleteAttempt', { id }, { teacher: true });
      patchT((t) => { t.attempts = t.attempts.filter((a) => a.id !== id); });
    },

    /* 錯題 */
    async getPractice() { return clone((await needS()).practice || {}); },
    async checkPractice(examId, qid, chosen) {
      const r = await call('practice', { examId, qid, chosen });
      sMut++;
      const key = examId + '/' + qid;
      if (S) {
        // 舊版後端不會回傳下次複習的時間，先在這裡算
        const wrongAt = S.attempts.reduce((t, a) => (a.examId === examId && a.status === 'submitted' && a.submittedAt > t ? a.submittedAt : t), '');
        r.review = r.review || Core.reviewNext(S.practice[key], r.full, wrongAt, Date.now());
        S.practice[key] = r.review;
        persist();
      }
      return r;
    },

    /* 題目圖片與通知信（老師） */
    async listImages() { return (await call('t_imageList', {}, { teacher: true })).names; },
    async putImages(images) { return call('t_putImages', { images }, { teacher: true }); },
    async getNotify() { return call('t_notify', {}, { teacher: true }); },
    async setNotify(email) { return call('t_setNotify', { email, site: location.href.split('#')[0] }, { teacher: true }); },

    /* 學生名單 */
    async listStudents() { return clone((await ensureT()).students); },
    async addStudent(name) {
      const s = await call('t_addStudent', { name }, { teacher: true });
      patchT((t) => { t.students.push(s); });
      return s;
    },
    async updateStudent(studentId, patch) {
      const s = await call('t_updateStudent', Object.assign({ studentId }, patch), { teacher: true });
      patchT((t) => {
        t.students = t.students.map((x) => (x.studentId === studentId ? s : x));
        t.attempts.forEach((a) => { if (a.studentId === studentId) { a.studentName = s.name; a.student = s.name; } });
      });
      return s;
    },

    /* 匯出與示範資料 */
    async exportAttempts() { return { kind: 'practice-attempts', attempts: [] }; },
    async importAttempts() { throw new Error('接上試算表後，成績會自動送到老師那裡，不需要匯入。'); },
    async exportAll() {
      const t = await ensureT(true);
      const exams = await teacherExams(t.exams.map((e) => e.id));
      return { kind: 'practice-sheet-export', exportedAt: new Date().toISOString(), exams, students: t.students, attempts: t.attempts };
    },
    async importAll() { throw new Error('試算表模式請直接在 Google 試算表的「版本記錄」還原。'); },
    async clearDemo() {
      await call('t_clearDemo', {}, { teacher: true });
      patchT((t) => { t.attempts = t.attempts.filter((a) => !a.demo); });
    },
    async addAttempts(list) {
      await call('t_addAttempts', { attempts: list.map((a) => Object.assign({}, a, { studentId: 'demo' })) }, { teacher: true });
      await ensureT(true);
    },

    /* 老師登入 */
    async hasTeacherPass() { return true; },
    async checkTeacherPass(pass) {
      try {
        const r = await call('login', { password: pass, light: 1 });
        dropTeacher();
        setToken(r.token);
        if (r.overview) adoptT(normalize(r.overview));
        return true;
      } catch (e) {
        if (e.code === 'badpass') return false;
        throw e;
      }
    },
    async setTeacherPass(pass) {
      const r = await call('t_changePassword', { password: pass }, { teacher: true });
      // 新版後端換密碼時會讓舊登入失效，並給這個分頁新的登入
      if (r && r.token) setToken(r.token);
    },
    teacherLoggedIn() {
      const t = getToken();
      if (!t) return false;
      const exp = Number(t.split('.')[1]);
      return exp > Date.now();
    },
    logout() { dropTeacher(); },

    pref: Local.pref,
  };

  window.Store = Store;
})();
