/* The bundled course stays public. Personal course content follows the signed-in account. */
(() => {
  "use strict";

  const main = { course_id: "", title: "习概题库" };
  const listKey = (id) => `xigai-course-content-v1:${id}`;
  const choiceKey = (id) => `xigai-selected-course-v1:${id}`;
  const courseIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const types = new Set(["单选", "多选", "判断", "填空", "简答"]);
  const byId = (id) => document.getElementById(id);
  const get = (key) => {
    try { return localStorage.getItem(key); }
    catch { return null; }
  };

  function isCourse(course) {
    return typeof course?.course_id === "string" && courseIdPattern.test(course.course_id) &&
      typeof course.title === "string" && course.title.trim() && typeof course.bank_version === "string" &&
      course.content?.topics && typeof course.content.topics === "object" &&
      Array.isArray(course.content.questions) && course.content.questions.length > 0 &&
      course.content.questions.every((q) => typeof q?.id === "string" && q.id.startsWith(`${course.course_id}-`) &&
        Object.hasOwn(course.content.topics, q.chapter) && types.has(q.type) &&
        typeof q.stem === "string" && q.options && Array.isArray(q.answer) && q.answer.length > 0);
  }

  function readCourses(account) {
    if (!account) return [];
    try {
      const data = JSON.parse(get(listKey(account)));
      return Array.isArray(data) ? data.filter(isCourse) : [];
    } catch { return []; }
  }

  const initialAccount = window.QuizAccount?.cachedAccountId?.();
  let account = initialAccount || null;
  let courses = readCourses(account);
  const active = courses.find((course) => course.course_id === get(choiceKey(account))) || null;
  let dialog, status, sheet, beforeSwitch;

  function refreshControls() {
    for (const button of document.querySelectorAll("[data-course-picker]")) {
      button.hidden = !account || (!courses.length && !active);
      button.querySelector("[data-current-course]").textContent = active?.title || main.title;
    }
    if (!dialog || !account) return;
    const selected = active?.course_id || main.course_id;
    const choices = [main, ...courses].map((course) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = course.title;
      button.setAttribute("aria-pressed", String(course.course_id === selected));
      button.classList.toggle("primary", course.course_id === selected);
      button.dataset.course = course.course_id;
      button.addEventListener("click", () => select(course.course_id));
      return button;
    });
    byId("course-options").replaceChildren(...choices);
  }

  function backToMain() {
    document.querySelector("main").inert = true;
    byId("mobile-tabs").inert = true;
    try { localStorage.removeItem(choiceKey(initialAccount)); }
    finally { location.reload(); }
  }

  function updateAccount(next) {
    if (account === next) return Boolean(active && next !== initialAccount);
    account = next;
    if (active && account !== initialAccount) {
      backToMain();
      return true;
    }
    courses = readCourses(account);
    if (dialog?.open) sheet.close();
    refreshControls();
    return false;
  }

  function studyRevision(course) {
    const revision = course?.content?.study_revision;
    return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
  }

  function receive(accountId, rows) {
    if (!accountId || accountId !== account || !Array.isArray(rows) || rows.some((row) => !isCourse(row))) return;
    const unchanged = courses.length === rows.length && courses.every((course, index) =>
      rows[index].course_id === course.course_id && rows[index].bank_version === course.bank_version &&
      rows[index].title === course.title && studyRevision(rows[index]) === studyRevision(course));
    if (unchanged) return;
    courses = rows;
    try { localStorage.setItem(listKey(account), JSON.stringify(courses)); }
    catch { /* The chooser reports an unavailable course if it cannot be persisted. */ }
    const latest = active && courses.find((course) => course.course_id === active.course_id);
    if (active && !latest) {
      backToMain();
      return;
    }
    refreshControls();
    if (latest && latest.bank_version === active.bank_version && studyRevision(latest) !== studyRevision(active)) {
      // An editorial update keeps the grading catalog and the current route intact.
      const studies = new Map(latest.content.questions.map(({ id, study }) => [id, study]));
      for (const question of active.content.questions) {
        if (studies.has(question.id)) question.study = studies.get(question.id);
      }
      active.content.study_revision = studyRevision(latest);
      window.dispatchEvent(new Event("quiz-course-study-updated"));
    }
  }

  async function select(courseId) {
    const owner = account;
    if (!owner || (courseId && !readCourses(owner).some((course) => course.course_id === courseId))) {
      status.textContent = "本机未能保存该题库，请释放存储空间后重试。";
      return;
    }
    if (courseId === (active?.course_id || "")) { sheet.close(); return; }
    if (status.textContent === "正在切换…") return;
    status.textContent = "正在切换…";
    try {
      await beforeSwitch?.();
      if (owner !== account) return;
      localStorage.setItem(choiceKey(owner), courseId);
      location.reload();
    } catch {
      status.textContent = "课程切换失败，请重试。";
    }
  }

  function setup(flush) {
    beforeSwitch = flush;
    dialog = byId("course-dialog");
    status = byId("course-status");
    sheet = window.QuizSheetMotion?.attach(dialog) || { close: () => dialog.close() };
    byId("course-close").onclick = sheet.close;
    for (const button of document.querySelectorAll("[data-course-picker]")) {
      button.onclick = () => { status.textContent = ""; dialog.showModal(); };
    }
    byId("course-desk-main").onclick = () => select("");
    if (active) {
      document.title = active.title;
      document.querySelector(".brand h1").textContent = active.title;
      byId("adventure-together").hidden = true;
      byId("leaderboard-home").hidden = true;
    }
    refreshControls();
  }

  window.QuizCourses = { active, setup, receive, updateAccount };
})();
