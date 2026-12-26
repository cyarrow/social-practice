/* 路由：#/ 開頭是學生端，#/t 開頭是老師端。 */
(function () {
  'use strict';
  const { route } = UI;
  // 學生頁面：試算表模式下要先確認專屬連結有效
  const student = (fn) => async (params) => {
    const r = await Store.ready();
    if (!r.ok) return Student.landing(r);
    return fn(params);
  };
  route('/s/:code', Student.enter);
  route('/', student(Student.home));
  route('/exam/:id', student(Student.intro));
  route('/take/:id', student(Student.take));
  route('/result/:id', student(Student.result));
  route('/wrong', student(Student.wrong));
  route('/practice', student(Student.practice));
  route('/practice/:examId', student(Student.practice));
  route('/history', student(Student.history));

  route('/t', Teacher.gate);
  route('/t/home', Teacher.home);
  route('/t/exams', Teacher.exams);
  route('/t/preview/:id', Teacher.preview);
  route('/t/edit/:id', Teacher.edit);
  route('/t/new', Teacher.edit);
  route('/t/import', Teacher.import);
  route('/t/build', Teacher.build);
  route('/t/reports', Teacher.reports);
  route('/t/attempt/:id', Teacher.attempt);
  route('/t/data', Teacher.data);
  route('/t/students', Teacher.students);

  // 背景更新拿到新資料時重畫目前的頁面；正在輸入、作答或開著對話框時不打擾
  const LIVE = ['/', '/history', '/wrong', '/t/home', '/t/exams', '/t/reports', '/t/students'];
  let offlineAt = 0;
  window.addEventListener('store', async ({ detail }) => {
    if (detail === 'offline') {
      if (Date.now() - offlineAt < 60000) return;
      offlineAt = Date.now();
      UI.toast('連不上伺服器，先顯示上次的資料', 4000);
      return;
    }
    const el = document.activeElement;
    const busy = document.querySelector('.modal-backdrop') || (el && el.matches('input, textarea, select'));
    if (detail === 'changed' && (busy || !LIVE.includes(UI.currentPath()))) return;
    const y = window.scrollY;
    await UI.render();
    window.scrollTo(0, y);
  });

  UI.start(() => UI.go('/'));
})();
