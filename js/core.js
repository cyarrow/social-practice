/*
 * 練習平台核心邏輯：資料格式、計分、文字匯入解析、答案編碼。
 * 不碰 DOM，瀏覽器（window.Core）和 Node（require）都能用；
 * 之後接 Google Apps Script 時，批改也會沿用這份程式。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Core = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LETTERS = 'ABCDEFGH';
  const META_VERSION = 2; // 摘要的欄位有變動時加一，試算表裡的舊摘要會自動重算

  /* ---------- 題目走訪 ---------- */

  // 依考卷順序列出每一題（題組會展開），並附上全卷題號
  function flatQuestions(exam) {
    const out = [];
    let no = 0;
    exam.sections.forEach((sec, si) => {
      sec.items.forEach((item) => {
        if (item.type === 'group') {
          item.questions.forEach((q) => out.push({ q, no: ++no, section: si, group: item }));
        } else {
          out.push({ q: item, no: ++no, section: si, group: null });
        }
      });
    });
    return out;
  }

  function maxScore(exam) {
    return round2(flatQuestions(exam).reduce((s, x) => s + (x.q.points || 0), 0));
  }

  /* ---------- 課次 ----------
   * 每一冊都有 L1、L2…，所以報表用「科目 冊次 課次」當作鍵值，例如「歷史 B4 L5」。
   */
  function bookOf(exam) {
    if (exam.book) return exam.book;
    const id = String(exam.id || '');
    const m = id.match(/-b(\d)l\d/i);
    if (m) return 'B' + m[1];
    // 還沒有冊次欄位時出的考卷都是第三冊
    return /-(202610|202611)$|^l5-(current-events|l10-review)$/.test(id) && !/^soc-/.test(id) ? 'B3' : '';
  }
  function lessonKey(subject, book, lesson) {
    const L = String(lesson || '').trim().replace(/\s+/g, ' ');
    if (!L || L === '未分類') return '未分類';
    if (/^(地理|歷史|公民|社會)/.test(L)) return L;
    const s = /^(地理|歷史|公民)$/.test(subject || '') ? subject + ' ' : '';
    return s + (book && /^L\d/i.test(L) ? book + ' ' : '') + L;
  }
  // 考卷摘要裡的 tags：{ 課次鍵值: [題目 id] }，反過來查每一題屬於哪一課
  function tagMap(exam) {
    const map = {};
    if (exam) Object.entries(examInfo(exam).tags || {}).forEach(([L, ids]) => ids.forEach((id) => { map[id] = L; }));
    return map;
  }
  // 各課次得分率。課次以考卷現在的標示為準，考卷被刪掉時才用交卷時存下的
  function lessonStats(attempts, exams) {
    const maps = {};
    (exams || []).forEach((e) => { maps[e.id] = tagMap(e); });
    const m = {};
    attempts.forEach((a) => Object.entries((a.result && a.result.perQ) || {}).forEach(([qid, p]) => {
      const key = (maps[a.examId] || {})[qid] || lessonKey(a.subject, bookOf({ id: a.examId }), p.lesson);
      m[key] = m[key] || { lesson: key, earned: 0, max: 0, count: 0 };
      m[key].earned += p.earned;
      m[key].max += p.max;
      m[key].count++;
    }));
    return Object.values(m)
      .map((x) => Object.assign(x, { earned: round2(x.earned), max: round2(x.max), rate: x.max ? x.earned / x.max : 0 }))
      .sort((a, b) => a.lesson.localeCompare(b.lesson, 'zh-Hant', { numeric: true }));
  }

  /* ---------- 第一次與重寫 ----------
   * 同一位學生同一份考卷，第一次交卷是正式成績，之後都是重寫。
   * 回傳 { 作答 id: 第幾次 }
   */
  function attemptNumbers(attempts) {
    const seen = {};
    const out = {};
    attempts.filter((a) => a.status === 'submitted')
      .slice().sort((a, b) => (a.startedAt || '').localeCompare(b.startedAt || ''))
      .forEach((a) => {
        const k = (a.studentId || a.student || '') + '/' + a.examId + (a.demo ? '/demo' : '');
        out[a.id] = seen[k] = (seen[k] || 0) + 1;
      });
    return out;
  }

  /* ---------- 錯題間隔複習 ----------
   * 答對後隔 3 天再練，再答對隔 7 天，連續答對 3 次才算學會；答錯就從頭來，隔天再練。
   * 少算 8 小時：晚上練的，隔天下午就可以再練，不用等到同一個時間。
   */
  const REVIEW_DAYS = [1, 3, 7];
  const REVIEW_GOAL = 3;
  function reviewDue(streak, at) {
    if (streak >= REVIEW_GOAL) return '';
    return new Date(Date.parse(at) + (REVIEW_DAYS[streak] * 24 - 8) * 3600000).toISOString();
  }
  // rec 是上次的練習紀錄；wrongAt 是最近一次考卷寫錯的時間，之後的練習才算數
  function reviewState(rec, wrongAt, now) {
    if (!rec || !rec.at || (wrongAt && rec.at <= wrongAt)) return { streak: 0, due: '', ready: true, learned: false };
    const n = rec.streak === undefined || rec.streak === null || rec.streak === '' ? (rec.correct ? 1 : 0) : Number(rec.streak);
    const due = rec.due || reviewDue(n, rec.at);
    const learned = n >= REVIEW_GOAL;
    return { streak: n, due: learned ? '' : due, ready: !learned && Date.parse(due) <= now, learned };
  }
  function reviewNext(rec, correct, wrongAt, now) {
    const at = new Date(now).toISOString();
    const st = reviewState(rec, wrongAt, now);
    if (!correct) return { at, correct: false, streak: 0, due: reviewDue(0, at) };
    // 還沒到時間就提早練對：不加次數，下次時間照舊
    if (st.streak > 0 && !st.ready) return { at, correct: true, streak: st.streak, due: st.due };
    const streak = st.streak + 1;
    return { at, correct: true, streak, due: reviewDue(streak, at) };
  }

  /* ---------- 作業 ----------
   * settings.assignedAt：指派時間；settings.due：期限（YYYY-MM-DD，當天結束前都算準時）
   */
  function dueTime(due) { return /^\d{4}-\d{2}-\d{2}$/.test(due || '') ? new Date(due + 'T23:59:59').getTime() : Infinity; }
  function homework(settings, attempts, now) {
    if (!settings || !settings.assignedAt) return null;
    const done = attempts.filter((a) => a.status === 'submitted' && a.submittedAt >= settings.assignedAt)
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))[0] || null;
    const end = dueTime(settings.due);
    return { done, due: settings.due || '', late: done ? Date.parse(done.submittedAt) > end : now > end };
  }

  /* ---------- 依弱點組卷 ----------
   * opts：{ exams: 完整考卷, lessons: 課次鍵值清單, count: 題數, attempts, id, title }
   * 先挑沒寫過的，再挑寫錯的，最後才是寫對的；題組整組一起挑。各課次輪流取題。
   */
  function buildPractice(opts) {
    const seen = {};
    (opts.attempts || []).filter((a) => a.status === 'submitted')
      .slice().sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
      .forEach((a) => Object.entries(a.result.perQ).forEach(([qid, p]) => { seen[a.examId + '/' + qid] = p.status; }));
    const pools = {};
    opts.lessons.forEach((L) => { pools[L] = []; });
    opts.exams.forEach((exam) => {
      const tags = tagMap(exam);
      exam.sections.forEach((sec) => sec.items.forEach((item) => {
        const qs = item.type === 'group' ? item.questions : [item];
        const L = qs.map((q) => tags[q.id]).find((t) => pools[t]);
        // 題組至少要有一半的題目屬於選的課次
        if (!L || qs.filter((q) => pools[tags[q.id]]).length * 2 < qs.length) return;
        const rank = qs.reduce((s, q) => {
          const st = seen[exam.id + '/' + q.id];
          return s + (!st ? 0 : st === 'correct' ? 2 : 1);
        }, 0) / qs.length;
        pools[L].push({ exam, item, qs, tags, rank, r: Math.random() });
      }));
    });
    Object.values(pools).forEach((p) => p.sort((a, b) => a.rank - b.rank || a.r - b.r));
    const picked = [];
    const stems = new Set();
    let n = 0;
    for (let more = true; more && n < opts.count;) {
      more = false;
      opts.lessons.forEach((L) => {
        while (n < opts.count && pools[L].length) {
          const c = pools[L].shift();
          // 題組會超過題數太多就跳過；同一題出現在兩份考卷時只取一次
          if ((n && n + c.qs.length > opts.count + 1) || c.qs.some((q) => stems.has(q.stem + q.options.join()))) continue;
          c.qs.forEach((q) => stems.add(q.stem + q.options.join()));
          picked.push(c);
          n += c.qs.length;
          more = true;
          break;
        }
      });
    }
    if (!n) return null;
    // 滿分 100：每題先給一樣的整數分，剩下的分給前面幾題
    const base = Math.floor(100 / n);
    let extra = 100 - base * n;
    let qn = 0;
    let gn = 0;
    const take = (c) => {
      const fix = (q) => Object.assign(JSON.parse(JSON.stringify(q)), { id: 'q' + (++qn), points: base + (extra-- > 0 ? 1 : 0), lesson: c.tags[q.id] });
      if (c.item.type !== 'group') return fix(c.item);
      return Object.assign(JSON.parse(JSON.stringify(c.item)), { id: 'g' + (++gn), questions: c.item.questions.map(fix) });
    };
    const kind = (c) => (c.item.type === 'group' ? 2 : c.item.type === 'multi' ? 1 : 0);
    const sections = [['單選題', 0], ['多選題', 1], ['題組', 2]].map(([title, k]) => ({
      title, note: k === 1 ? '依學測方式計分' : '', items: picked.filter((c) => kind(c) === k).map(take),
    })).filter((s) => s.items.length);
    const subs = [...new Set(opts.lessons.map((L) => L.split(' ')[0]))];
    const exam = {
      id: opts.id, title: opts.title,
      subject: subs.length === 1 && /^(地理|歷史|公民)$/.test(subs[0]) ? subs[0] : '社會',
      lessons: [...new Set(flatQuestions({ sections }).map((x) => x.q.lesson))],
      timeLimit: Math.max(10, Math.round(n * 1.2)), description: '依較弱的課次從題庫挑題組成的練習。',
      sources: [], sections, createdAt: opts.date || '',
    };
    return exam;
  }

  /* ---------- 題目圖片 ---------- */
  function examImages(exam) {
    const out = [];
    exam.sections.forEach((s) => s.items.forEach((it) => [it].concat(it.questions || []).forEach((x) => {
      if (x.image && x.image.src && !out.includes(x.image.src)) out.push(x.image.src);
    })));
    return out;
  }
  // 放在 images/ 裡的圖，回傳檔名；外部網址回傳空字串
  function localImage(src) {
    const m = String(src || '').trim().match(/^images\/([\w.-]+\.(?:png|jpe?g|webp|gif))$/i);
    return m ? m[1] : '';
  }

  // 考卷摘要：列表和考前說明只需要這些，不必下載整份題目
  function examMeta(exam) {
    const qs = flatQuestions(exam);
    const book = bookOf(exam);
    const tags = {};
    qs.forEach(({ q }) => { const L = lessonKey(exam.subject, book, q.lesson); (tags[L] = tags[L] || []).push(q.id); });
    return {
      lite: true, mv: META_VERSION, book, tags,
      id: exam.id, title: exam.title, subject: exam.subject || '', lessons: exam.lessons || [],
      timeLimit: exam.timeLimit, description: exam.description || '', createdAt: exam.createdAt || '', origin: exam.origin || '',
      count: qs.length, max: maxScore(exam), hasMulti: qs.some((x) => x.q.type === 'multi'),
      sections: exam.sections.map((s, si) => ({ title: s.title, note: s.note || '', count: qs.filter((x) => x.section === si).length })),
    };
  }
  // 拿到的可能是摘要，也可能是整份考卷，一律回傳摘要
  function examInfo(exam) { return exam.lite ? exam : examMeta(exam); }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  // 只留下 A–H、去掉重複並排序；數字、物件之類的輸入一律當成沒作答
  function normAnswer(a) {
    if (Array.isArray(a)) a = a.filter((x) => typeof x === 'string').join('');
    if (typeof a !== 'string') return '';
    const s = a.slice(0, 64).toUpperCase();
    return [...new Set(s.split('').filter((c) => LETTERS.includes(c)))].sort().join('');
  }

  // 網址只接受 http:// 或 https:// 開頭（擋掉 javascript: 之類的連結）
  function isWebUrl(u) {
    return typeof u === 'string' && /^https?:\/\/[^\s<>"']+$/i.test(u.trim());
  }

  /* ---------- 計分 ---------- */

  // 學測多選計分：n 個選項錯 k 個，得 (n − 2k) / n × 配分，低於 0 以 0 計；未作答 0 分
  function scoreMulti(chosen, correct, nOptions, points) {
    chosen = normAnswer(chosen);
    correct = normAnswer(correct);
    if (!chosen) return 0;
    let wrong = 0;
    for (let i = 0; i < nOptions; i++) {
      const L = LETTERS[i];
      if (chosen.includes(L) !== correct.includes(L)) wrong++;
    }
    return round2(Math.max(0, (nOptions - 2 * wrong) / nOptions) * points);
  }

  function scoreQuestion(q, chosen) {
    chosen = normAnswer(chosen);
    if (q.type === 'multi') return scoreMulti(chosen, q.answer, q.options.length, q.points);
    return chosen && chosen === normAnswer(q.answer) ? q.points : 0;
  }

  // answers: { 題目id: 'AB' }；回傳整份考卷的批改結果
  function grade(exam, answers) {
    const perQ = {};
    const byLesson = {};
    const bySection = exam.sections.map((s) => ({ title: s.title, earned: 0, max: 0 }));
    let earned = 0;
    let max = 0;
    flatQuestions(exam).forEach(({ q, section }) => {
      const chosen = normAnswer(answers[q.id]);
      const got = scoreQuestion(q, chosen);
      perQ[q.id] = {
        chosen,
        earned: got,
        max: q.points,
        status: !chosen ? 'blank' : got === q.points ? 'correct' : got > 0 ? 'partial' : 'wrong',
      };
      earned += got;
      max += q.points;
      bySection[section].earned += got;
      bySection[section].max += q.points;
      const L = q.lesson || '未分類';
      byLesson[L] = byLesson[L] || { earned: 0, max: 0 };
      byLesson[L].earned += got;
      byLesson[L].max += q.points;
    });
    bySection.forEach((s) => { s.earned = round2(s.earned); s.max = round2(s.max); });
    Object.values(byLesson).forEach((s) => { s.earned = round2(s.earned); s.max = round2(s.max); });
    return { earned: round2(earned), max: round2(max), perQ, bySection, byLesson };
  }

  /* ---------- 答案編碼 ----------
   * 發布出去的題庫把答案和解析編碼起來，打開原始碼不會直接看到。
   * 這只是遮擋，不是加密；真正保密要等改成由 Google Apps Script 批改。
   */
  function b64encode(str) {
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
    return btoa(unescape(encodeURIComponent(str)));
  }
  function b64decode(str) {
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'base64').toString('utf8');
    return decodeURIComponent(escape(atob(str)));
  }
  function sealExam(exam) {
    const copy = JSON.parse(JSON.stringify(exam));
    flatQuestions(copy).forEach(({ q }) => {
      q.key = b64encode(JSON.stringify({ a: q.answer, e: q.explanation || '' })).split('').reverse().join('');
      delete q.answer;
      delete q.explanation;
    });
    copy.sealed = true;
    return copy;
  }
  function unsealExam(exam) {
    if (!exam.sealed) return exam;
    const copy = JSON.parse(JSON.stringify(exam));
    flatQuestions(copy).forEach(({ q }) => {
      const k = JSON.parse(b64decode(q.key.split('').reverse().join('')));
      q.answer = k.a;
      q.explanation = k.e;
      delete q.key;
    });
    delete copy.sealed;
    return copy;
  }

  /* ---------- 圖片 ----------
   * image: { src, alt }。src 只能是 images/ 底下的相對路徑，或 https:// 網址；
   * 不接受 http:、javascript:、data: 等其他寫法，也不能用 .. 跳出 images/。
   */
  function isImageSrc(src) {
    if (typeof src !== 'string' || !src || /[\\<>"'\u0000-\u001f]/.test(src)) return false;
    if (/^https:\/\/[^/\s]+/i.test(src)) return true;
    return /^images\/[^/]/.test(src) && !src.includes('..') && !/\/$/.test(src);
  }
  // 回傳圖片設定的問題（空陣列表示沒問題）
  function imageErrors(img) {
    if (img === undefined || img === null) return [];
    if (typeof img !== 'object') return ['圖片格式不對'];
    const errs = [];
    const src = typeof img.src === 'string' ? img.src.trim() : '';
    if (!src) errs.push('圖片沒有路徑或網址');
    else if (!isImageSrc(src)) errs.push(`圖片要放在 images/ 資料夾（寫成 images/檔名），或用 https:// 開頭的網址（目前是「${src.slice(0, 40)}」）`);
    if (typeof img.alt !== 'string' || !img.alt.trim()) errs.push('圖片沒有替代文字');
    return errs;
  }

  /* ---------- 檢查考卷資料 ---------- */
  function validateExam(exam) {
    const errs = [];
    if (!exam.title) errs.push('缺少考卷標題');
    if (!exam.timeLimit || exam.timeLimit <= 0) errs.push('作答時間需大於 0');
    if (!exam.sections || !exam.sections.length) errs.push('考卷沒有任何大題');
    const ids = new Set();
    flatQuestions(exam).forEach(({ q, no }) => {
      const tag = `第 ${no} 題`;
      if (ids.has(q.id)) errs.push(`${tag}：題目代號重複（${q.id}）`);
      ids.add(q.id);
      if (!q.stem) errs.push(`${tag}：沒有題幹`);
      if (!q.options || q.options.length < 2) errs.push(`${tag}：選項少於 2 個`);
      const a = normAnswer(q.answer);
      if (!a) errs.push(`${tag}：沒有答案`);
      if (q.type === 'single' && a.length > 1) errs.push(`${tag}：單選題只能有一個答案`);
      if (a && q.options && a.split('').some((L) => LETTERS.indexOf(L) >= q.options.length)) {
        errs.push(`${tag}：答案超出選項範圍`);
      }
      if (!(q.points > 0)) errs.push(`${tag}：配分需大於 0`);
      imageErrors(q.image).forEach((e) => errs.push(`${tag}：${e}`));
    });
    (exam.sections || []).forEach((sec) => (sec.items || []).forEach((item) => {
      if (item.type !== 'group') return;
      imageErrors(item.image).forEach((e) => errs.push(`題組「${item.title || '未命名'}」：${e}`));
    }));
    (exam.sources || []).forEach((src, i) => {
      if (!isWebUrl(src && src.url)) errs.push(`資料來源第 ${i + 1} 筆：網址要用 http:// 或 https:// 開頭`);
    });
    return errs;
  }

  /* ---------- 文字匯入 ----------
   * 格式（詳見 docs/匯入格式.md）：
   *   #考卷 標題   #科目 歷史   #時間 40   #課次 L4,L5   #說明 ...
   *   #來源 第 3 題 | 標題 | 網址
   *   ## 單選題 2        ← 大題，數字是每題配分
   *   1. 題幹
   *   | 表頭 | 表頭 |     ← 題幹裡的表格（第一列為表頭）
   *   圖片：images/檔名.png | 替代文字   ← 寫在題幹下面（選項前）；寫在題組文章裡就是題組的圖
   *   (A) 選項 ……
   *   答案：C   解析：……   課次：L5   出處：講義 p.24   配分：3   題型：多選
   *   ## 題組 3
   *   【題組一：標題】     ← 之後到第一個題號前的文字都是文章段落
   */
  function parseText(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const exam = {
      id: '', title: '', subject: '', lessons: [], timeLimit: 40, description: '',
      settings: { reveal: 'immediate', published: true },
      sections: [], sources: [],
    };
    const errors = [];
    let sec = null;
    let group = null;
    let q = null;
    let field = null; // 正在接續的欄位（解析可跨行）
    let qid = 0;
    let gid = 0;

    const secType = () => (sec && sec.kind) || 'single';
    function finishQ() { q = null; field = null; }
    function newSection(kindWord, title, points) {
      finishQ();
      group = null;
      const kind = /多選/.test(kindWord) ? 'multi' : /題組|閱讀/.test(kindWord) ? 'group' : 'single';
      sec = { title: title.trim(), kind, points: points ? Number(points) : null, items: [] };
      exam.sections.push(sec);
    }

    lines.forEach((raw, i) => {
      const line = raw.trim();
      const ln = i + 1;
      if (!line) { field = null; return; }

      let m;
      if ((m = line.match(/^#(考卷|科目|冊次|時間|課次|說明|來源|代號)\s*[:：]?\s*(.*)$/))) {
        const v = m[2].trim();
        if (m[1] === '考卷') exam.title = v;
        else if (m[1] === '科目') exam.subject = v;
        else if (m[1] === '冊次') {
          if (/^B\d$/i.test(v)) exam.book = v.toUpperCase();
          else errors.push(`第 ${ln} 行：冊次格式是 B 加數字，例如 B3`);
        }
        else if (m[1] === '時間') exam.timeLimit = parseInt(v, 10) || 40;
        else if (m[1] === '課次') exam.lessons = v.split(/[,，、\s]+/).filter(Boolean);
        else if (m[1] === '說明') exam.description = v;
        else if (m[1] === '代號') exam.id = v;
        else if (m[1] === '來源') {
          const parts = v.split('|').map((s) => s.trim());
          if (parts.length >= 3) exam.sources.push({ ref: parts[0], title: parts[1], url: parts[2] });
          else if (parts.length === 2) exam.sources.push({ ref: '', title: parts[0], url: parts[1] });
          else errors.push(`第 ${ln} 行：來源格式應為「題號 | 標題 | 網址」`);
        }
        return;
      }
      if ((m = line.match(/^##\s*(.+?)(?:\s+(\d+(?:\.\d+)?))?\s*$/))) {
        newSection(m[1], m[1], m[2]);
        return;
      }
      if ((m = line.match(/^【(.+)】$/))) {
        if (!sec) newSection('題組', '題組', null);
        finishQ();
        group = { id: 'g' + (++gid), type: 'group', title: m[1].trim(), passage: [], questions: [] };
        sec.items.push(group);
        return;
      }
      if ((m = line.match(/^(\d+)\s*[.．、]\s*(.+)$/))) {
        if (!sec) newSection('單選題', '單選題', null);
        q = {
          id: 'q' + (++qid),
          type: secType() === 'multi' ? 'multi' : 'single',
          stem: m[2].trim(),
          options: [],
          answer: '',
          explanation: '',
          lesson: '',
          ref: '',
          points: sec.points || 0,
        };
        if (group) group.questions.push(q);
        else sec.items.push(q);
        field = 'stem';
        return;
      }
      if ((m = line.match(/^圖片\s*[:：]\s*(.*)$/)) && (q || group)) {
        if (q && q.options.length) { errors.push(`第 ${ln} 行：圖片要寫在題幹下面、選項前面`); return; }
        const target = q || group;
        const bar = m[1].indexOf('|');
        const src = (bar < 0 ? m[1] : m[1].slice(0, bar)).trim();
        const alt = bar < 0 ? '' : m[1].slice(bar + 1).trim();
        if (target.image) errors.push(`第 ${ln} 行：${q ? '每題' : '每個題組'}只能放一張圖`);
        else if (!src) errors.push(`第 ${ln} 行：圖片沒有寫路徑或網址`);
        else if (!alt) errors.push(`第 ${ln} 行：圖片要寫替代文字，格式是「圖片：路徑或網址 | 替代文字」`);
        else target.image = { src, alt };
        return;
      }
      if (!q) {
        if (group) { group.passage.push(line); return; }
        errors.push(`第 ${ln} 行：不知道這行屬於哪一題（「${line.slice(0, 20)}」）`);
        return;
      }
      if ((m = line.match(/^[(（]\s*([A-Ha-h])\s*[)）]\s*(.*)$/))) {
        const idx = LETTERS.indexOf(m[1].toUpperCase());
        if (idx !== q.options.length) errors.push(`第 ${ln} 行：選項 (${m[1]}) 順序不對`);
        q.options.push(m[2].trim());
        field = 'option';
        return;
      }
      if ((m = line.match(/^(答案|解析|課次|出處|配分|題型)\s*[:：]\s*(.*)$/))) {
        const v = m[2].trim();
        if (m[1] === '答案') q.answer = normAnswer(v);
        else if (m[1] === '解析') { q.explanation = v; field = 'explanation'; return; }
        else if (m[1] === '課次') q.lesson = v;
        else if (m[1] === '出處') q.ref = v;
        else if (m[1] === '配分') q.points = Number(v) || q.points;
        else if (m[1] === '題型') q.type = /多/.test(v) ? 'multi' : 'single';
        field = null;
        return;
      }
      if (line.startsWith('|') && field === 'stem') {
        const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
        if (cells.every((c) => /^:?-+:?$/.test(c))) return; // Markdown 分隔列
        q.table = q.table || [];
        q.table.push(cells);
        return;
      }
      // 接續上一個欄位的文字
      if (field === 'stem') q.stem += '\n' + line;
      else if (field === 'explanation') q.explanation += '\n' + line;
      else if (field === 'option') q.options[q.options.length - 1] += line;
      else errors.push(`第 ${ln} 行：無法辨識（「${line.slice(0, 20)}」）`);
    });

    if (!exam.title) errors.push('缺少「#考卷 標題」');
    exam.sections.forEach((s) => {
      s.note = (s.points ? `每題 ${s.points} 分` : '') + (s.kind === 'multi' ? '；依學測方式計分' : '');
      delete s.kind;
      delete s.points;
    });
    if (!exam.lessons.length) {
      exam.lessons = [...new Set(flatQuestions(exam).map((x) => x.q.lesson).filter(Boolean))];
    } else if (exam.lessons.length === 1) {
      flatQuestions(exam).forEach((x) => { if (!x.q.lesson) x.q.lesson = exam.lessons[0]; });
    }
    if (exam.sections.length) validateExam(exam).forEach((e) => errors.push(e));
    return { exam, errors };
  }

  /* ---------- 其他小工具 ---------- */
  function uid(prefix) {
    return (prefix || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function letter(i) { return LETTERS[i]; }

  return {
    LETTERS, letter, flatQuestions, maxScore, examMeta, examInfo, normAnswer, isWebUrl, scoreMulti, scoreQuestion, grade,
    sealExam, unsealExam, validateExam, parseText, uid, round2, isImageSrc, imageErrors,
    META_VERSION, bookOf, lessonKey, tagMap, lessonStats, attemptNumbers, REVIEW_GOAL, reviewState, reviewNext, dueTime, homework, buildPractice, examImages, localImage,
  };
});
