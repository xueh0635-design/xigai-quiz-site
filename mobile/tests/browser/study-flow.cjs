// Run after the repository build, with Playwright Chromium installed:
// node --test mobile/tests/browser/*.cjs
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { createServer } = require("node:http");
const { readFile } = require("node:fs/promises");
const { resolve, sep, extname } = require("node:path");
const { chromium } = require("playwright");
const root = resolve(__dirname, "../../..");
let server, browser, origin;

before(async () => {
  server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/storage-fixture") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<script type="module">import {createQuizStore} from '/mobile/quiz-store.mjs';
          window.openStore = () => createQuizStore({scope:'account:browser-fixture'}); window.storeReady=true;</script>`);
        return;
      }
      const path = resolve(root, "." + decodeURIComponent(url.pathname));
      if (!path.startsWith(root + sep)) { response.writeHead(403); response.end(); return; }
      let bytes = await readFile(path);
      if (url.searchParams.get("fault") === "optional") {
        const html = bytes.toString();
        const marker = html.match(/<script\b[^>]*>\s*"use strict";\s*const allQuestions\b/)?.[0];
        assert.ok(marker, "the built page must retain the study script for the fault injection");
        bytes = Buffer.from(html.replace(marker, `<script>
          window.QuizTutor={connect(){throw Error('fixture tutor failure')},questionContext(){return null}};
          window.QuizDevelopmentRequests={connect(){throw Error('fixture feedback failure')}};
          </script>\n` + marker));
      }
      response.setHeader("Content-Type", ({ ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
        ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp" }[extname(path)] || "application/octet-stream") + "; charset=utf-8");
      response.end(bytes);
    } catch (error) { response.writeHead(500); response.end(String(error)); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function context(t, options = {}) {
  const value = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce", ...options });
  await value.route("https://**", (route) => route.abort()); // Never contact the production backend.
  t.after(() => value.close());
  return value;
}
const ready = (page) => page.waitForFunction(() => document.documentElement.dataset.studyReady === "true");

test("a personal course reuses practice, references, knowledge and account-scoped progress", async (t) => {
  const ctx = await context(t, { isMobile: true, hasTouch: true });
  const owner = "10000000-0000-4000-8000-000000000001";
  const other = "10000000-0000-4000-8000-000000000002";
  const topic = "专题练习";
  const item = (number, type, answer, options = {}) => ({
    id: `fixture-art-${number}`, number, type, stem: `题面 ${number}`, chapter: topic,
    options, answer, review_status: "可练习", source: "自测",
  });
  const course = { course_id: "fixture-art", title: "艺术练习", bank_version: "fixture-v1", content: {
    study_revision: 1,
    topics: { [topic]: "专题说明" },
    questions: [
      item(1, "单选", ["B"], { A: "甲", B: "乙" }),
      item(2, "多选", ["A", "C"], { A: "甲", B: "乙", C: "丙" }),
      item(3, "判断", ["B"], { A: "对", B: "错" }),
      item(4, "填空", ["第一空", "第二空"]),
      item(5, "简答", ["参考答案正文"]),
    ],
    knowledge: { concepts: [{ id: "art", chapter: topic, title: "艺术作品", keywords: ["题面"], summary: "形式与内容" }] },
  } };
  for (const q of course.content.questions) {
    q.study = { explanation: `解析 ${q.number}` };
    if (["单选", "多选"].includes(q.type)) q.study.option_analysis =
      Object.fromEntries(Object.keys(q.options).map((letter) => [letter, `背景 ${q.number} ${letter}`]));
  }
  const calls = [];
  await ctx.exposeBinding("trackCourseSync", (_source, call) => calls.push(call));
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(({ id, course }) => {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
      const path = url.pathname;
      if (path.endsWith("/quiz_members")) return Response.json([{ account_id: id }]);
      if (path.endsWith("/quiz_personal_courses")) return Response.json(url.searchParams.get("account_id") === `eq.${id}` ? [course] : []);
      if (path.endsWith("/quiz_sync_v2") || path.endsWith("/quiz_personal_course_sync")) {
        const body = input instanceof Request ? await input.clone().json() : JSON.parse(init.body);
        await window.trackCourseSync({ path, ...body });
        return Response.json({ version: 2, rows: [], attemptRows: [], next_cursor: body.cursor,
          has_more: false, ack: { changes: body.changes.map((value) => value.change_id),
            attempts: body.attempts.map((value) => value.event_id) } });
      }
      return originalFetch(input, init);
    };
    if (sessionStorage.getItem("course-tested-auth")) return;
    sessionStorage.setItem("course-tested-auth", "true");
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const base64 = (part) => btoa(JSON.stringify(part)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
    const token = base64({ alg: "HS256", typ: "JWT" }) + "." + base64({ sub: id, exp: expiry }) + ".test";
    localStorage.setItem("xigai-supabase-auth-v1", JSON.stringify({
      access_token: token, refresh_token: "fixture", expires_at: expiry, user: { id, email: "fixture@example.com" },
    }));
  }, { id: owner, course });
  await page.goto(origin + "/docs/index.html"); await ready(page);
  const picker = page.locator("[data-course-picker]");
  try { await picker.waitFor({ state: "visible", timeout: 10000 }); }
  catch (error) {
    const state = await page.evaluate((id) => ({ label: document.getElementById("account-label").textContent,
      ready: document.documentElement.dataset.studyReady, account: window.QuizAccount.cachedAccountId() === id,
      courseCached: Boolean(localStorage.getItem(`xigai-course-content-v1:${id}`)) }), owner);
    throw new Error(`Course picker did not load: ${JSON.stringify(state)} ${JSON.stringify(errors)}`, { cause: error });
  }
  const mainId = await page.evaluate(async () => {
    const first = questions.find((q) => q.type === "单选");
    start([first.id, questions.find((q) => q.type === "判断").id], "practice");
    await sync.flush();
    return first.id;
  });
  await page.locator("#back").click();
  await page.evaluate((id) => {
    const key = `xigai-course-content-v1:${id}`;
    const cached = JSON.parse(localStorage.getItem(key));
    for (const entry of cached) {
      delete entry.content.study_revision;
      for (const question of entry.content.questions) delete question.study;
    }
    localStorage.setItem(key, JSON.stringify(cached));
  }, owner);
  await picker.click();
  await page.getByRole("button", { name: "艺术练习", exact: true }).click();
  await ready(page);
  await page.waitForFunction(() => document.querySelector(".brand h1")?.textContent === "艺术练习" && !document.querySelector("main").inert);
  assert.equal(await page.locator("#inventory").textContent(), "5 道原题");
  assert.equal(await page.locator('#types input[value="简答"]').count(), 1);

  await page.locator("#route-study-cards").click();
  assert.equal(await page.locator("#study-card-position").textContent(), "第 1 / 5 张");
  assert.match(await page.locator("#study-card-answer").textContent(), /B.*乙/);
  assert.equal(await page.locator("#study-card-explanation").textContent(), "解析 1");
  assert.deepEqual(await page.locator("#study-card-options li p").allTextContents(), ["背景 1 A", "背景 1 B"]);
  assert.equal(await page.getByRole("button", { name: /^(上一张|下一张)$/ }).count(), 0);
  assert.equal(await page.getByText("左右滑动翻卡").isVisible(), true);
  const touch = await ctx.newCDPSession(page);
  async function swipe(dx) {
    const x = dx < 0 ? 280 : 110;
    const y = 510;
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const fraction of [0.25, 0.6, 1]) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove",
        touchPoints: [{ x: x + dx * fraction, y }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await swipe(150);
  assert.equal(await page.locator("#study-card-position").textContent(), "第 1 / 5 张");
  await swipe(-150);
  assert.match(await page.locator("#study-card-answer").textContent(), /A.*甲\nC.*丙/);
  await touch.send("Input.synthesizeScrollGesture", {
    x: 190, y: 510, yDistance: -175, speed: 410, gestureSourceType: "touch", preventFling: true,
  });
  assert.equal(await page.locator("#study-card-position").textContent(), "第 2 / 5 张");
  await swipe(150);
  assert.equal(await page.locator("#study-card-position").textContent(), "第 1 / 5 张");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#study-card-position").textContent(), "第 2 / 5 张");
  for (let step = 0; step < 4; step++) await swipe(-150);
  assert.equal(await page.locator("#study-card-position").textContent(), "第 5 / 5 张");
  assert.equal(await page.locator("#study-card-answer").textContent(), "参考答案正文");
  assert.equal(await page.locator("#study-card-answer-label").textContent(), "参考答案");
  assert.equal(await page.evaluate(() => state.session), null);
  assert.ok(calls.every((call) => call.attempts.length === 0));
  await page.locator("#study-card-practice").click();
  assert.equal(await page.locator("#question-option-analysis").isVisible(), false);
  assert.equal(await page.locator("#study-note").isVisible(), false);
  await page.clock.install();
  await page.locator("#options button").first().click();
  assert.equal(await page.locator("#feedback").getAttribute("data-state"), "incorrect");
  await page.clock.fastForward(5000);
  assert.equal(await page.locator("#quiz").getAttribute("data-question-id"), "fixture-art-1");
  assert.deepEqual(await page.locator("#question-option-analysis li p").allTextContents(), ["背景 1 A", "背景 1 B"]);
  await page.evaluate(() => showHistoryQuestion(current()));
  assert.deepEqual(await page.locator("#history-option-analysis li p").allTextContents(), ["背景 1 A", "背景 1 B"]);
  await page.locator("#history-question-close").click();
  await page.locator("#star").click();
  const setAdvanceDelay = (value) => page.evaluate((delay) => {
    const setting = $("auto-advance-delay");
    setting.value = delay;
    setting.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await setAdvanceDelay("1500");
  await page.evaluate(() => {
    goToQuestion(1);
    choose("A"); choose("C"); submit();
  });
  assert.equal(await page.locator("#feedback").getAttribute("data-state"), "correct");
  await page.clock.runFor(1499);
  assert.equal(await page.locator("#quiz").getAttribute("data-question-id"), "fixture-art-2");
  await page.clock.runFor(1);
  assert.equal(await page.locator("#quiz").getAttribute("data-question-id"), "fixture-art-3");
  await setAdvanceDelay("0");
  await page.evaluate(() => choose("B"));
  assert.equal(await page.locator("#feedback").getAttribute("data-state"), "correct");
  await page.clock.runFor(5100);
  assert.equal(await page.locator("#quiz").getAttribute("data-question-id"), "fixture-art-3");
  await page.clock.resume();
  await page.evaluate(async () => {
    goToQuestion(3);
    await sync.flush();
  });
  assert.equal(await page.locator("#answer-heading").textContent(), "参考答案");
  assert.match(await page.locator("#answer-text").textContent(), /第 1 空.*第一空\n第 2 空.*第二空/);
  await page.evaluate(() => goToQuestion(4));
  assert.equal(await page.locator("#answer-text").textContent(), "参考答案正文");
  await page.waitForFunction(() => !document.querySelector("main").inert);
  await page.locator('#mobile-tabs [data-study-tab="knowledge"]').click();
  assert.match(await page.locator("#knowledge-count").textContent(), /1 道有考点线索/);
  assert.equal(await page.locator("#knowledge-wrong").textContent(), "1");
  await page.locator('#mobile-tabs [data-study-tab="practice"]').click();
  await picker.click();
  await page.getByRole("button", { name: "习概题库", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.studyReady === "true" &&
    document.querySelector(".brand h1")?.textContent === "习概题库" &&
    !document.querySelector("main").inert && state.session);
  assert.equal(await page.evaluate(() => current()?.id), mainId);
  assert.equal(await page.evaluate(() => Object.hasOwn(state.history, "fixture-art-1")), false);
  assert.ok(calls.some((call) => call.expected_course === "fixture-art" && call.attempts.some((value) =>
    value.question_id === "fixture-art-1" && value.catalog_version === "fixture-v1")));
  assert.ok(calls.filter((call) => call.path.endsWith("quiz_sync_v2")).every((call) =>
    call.attempts.every((value) => !value.question_id.startsWith("fixture-art"))));

  await page.evaluate(({ owner, other }) => {
    const auth = JSON.parse(localStorage.getItem("xigai-supabase-auth-v1"));
    auth.user.id = other;
    localStorage.setItem("xigai-supabase-auth-v1", JSON.stringify(auth));
    localStorage.setItem(`xigai-selected-course-v1:${owner}`, "fixture-art");
  }, { owner, other });
  await page.reload();
  await ready(page);
  assert.equal(await page.locator(".brand h1").textContent(), "习概题库");
  assert.deepEqual(errors, []);
});

test("two real browser tabs keep both offline outboxes after both pages close", async (t) => {
  const ctx = await context(t);
  const a = await ctx.newPage(), b = await ctx.newPage();
  for (const page of [a, b]) {
    await page.goto(origin + "/storage-fixture");
    await page.waitForFunction(() => window.storeReady);
    await page.evaluate(async () => { window.testStore = await openStore(); });
  }
  await ctx.setOffline(true);
  await Promise.all([a, b].map((page, index) => page.evaluate(async (number) => {
    const id = `q-${number}`;
    await testStore.commit([["history", id, { wrong: false }, {
      event_id: crypto.randomUUID(), question_id: id, selected: ["A"], occurred_at: Date.now(), mode: "practice", catalog_version: "fixture",
    }]]);
  }, index)));
  await a.close(); await b.close();
  // The local test HTTP server must be reachable to load a fresh document;
  // all production HTTPS requests remain blocked throughout this test.
  await ctx.setOffline(false);
  const reopened = await ctx.newPage();
  await reopened.goto(origin + "/storage-fixture");
  await reopened.waitForFunction(() => window.storeReady);
  const result = await reopened.evaluate(async () => {
    const store = await openStore();
    return { pending: Object.keys((await store.read()).pending).sort(), attempts: (await store.pendingAttempts()).length };
  });
  assert.deepEqual(result, { pending: ["history:q-0", "history:q-1"], attempts: 2 });
});

test("an unfinished exam survives other chapters and a page reload", async (t) => {
  const ctx = await context(t); const page = await ctx.newPage(); const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/docs/index.html"); await ready(page);
  await page.evaluate(() => startChapterTest("导论", "all"));
  await page.locator("#options .option").first().click();
  const before = await page.evaluate(() => ({ sid: state.session.sid, id: current().id, selected: state.session.selected.slice() }));
  await page.locator("#back").click();
  await page.evaluate(() => startChapterTest("第一章", "all"));
  await page.locator("#options .option").first().click();
  await page.locator("#back").click();
  await page.evaluate(() => openChapter("第二章", { bank: "all" }));
  await page.evaluate(() => guestWrites);
  await page.reload(); await ready(page);
  await page.evaluate(() => startChapterTest("导论", "all"));
  const after = await page.evaluate(() => ({ sid: state.session.sid, id: current().id, selected: state.session.selected.slice(),
    drafts: Object.keys(state.drafts).length }));
  assert.deepEqual({ sid: after.sid, id: after.id, selected: after.selected }, before);
  assert.ok(after.drafts >= 3);
  assert.deepEqual(errors, []);
});

test("the reloaded resume entry respects newer drafts and completed-draft tombstones", async (t) => {
  for (const deleted of [false, true]) {
    const ctx = await context(t); const page = await ctx.newPage();
    await page.goto(origin + "/docs/index.html"); await ready(page);
    const saved = await page.evaluate(async (closed) => {
      const pool = questions.filter((question) => question.chapter === "导论" && question.type === "单选").slice(0, 2);
      const sid = crypto.randomUUID();
      const session = { sid, ids: pool.map((question) => question.id), index: 0, mode: "chapter-test",
        bankScope: "all", routePlan: { chapter: "导论", kind: "test" }, selected: [], results: {}, drafts: {}, updatedAt: 999 };
      const selected = [pool[1].answer[0]];
      await guestStore.accept({ rows: [
        { kind: "draft", record_key: sid, revision: 300, change_id: crypto.randomUUID(),
          payload: closed ? null : { ...session, index: 1, selected, updatedAt: 1 } },
        { kind: "session", record_key: "resume", revision: 200, change_id: crypto.randomUUID(), payload: session },
      ] });
      return { sid, questionId: pool[1].id, selected };
    }, deleted);
    await page.reload(); await ready(page);
    await page.evaluate(() => startChapterTest("导论", "all"));
    const resumed = await page.evaluate(() => ({ sid: state.session.sid, questionId: current().id,
      selected: state.session.selected.slice() }));
    if (deleted) assert.notEqual(resumed.sid, saved.sid, "a closed draft must not reappear through the old resume record");
    else assert.deepEqual(resumed, saved);
  }
});

test("a submitted exam appends one event per answer and retains its result independently", async (t) => {
  const ctx = await context(t); const page = await ctx.newPage();
  await page.goto(origin + "/docs/index.html"); await ready(page);
  await page.evaluate(() => {
    const item = questions.find((question) => question.chapter === "导论" && question.type === "单选");
    start([item.id], "chapter-test", { bankScope: "all", routePlan: { chapter: "导论", kind: "test" } });
    choose(item.answer[0]);
  });
  await page.locator("#submit").click();
  await page.evaluate(() => guestWrites);
  const before = await page.evaluate(async () => ({ test: state.chapterTests["all:导论"], attempts: (await guestStore.attempts()).length }));
  assert.equal(before.test.correct, 1); assert.equal(before.test.total, 1); assert.equal(before.attempts, 1);
  await page.evaluate(() => openChapter("第二章", { bank: "all" }));
  await page.evaluate(() => guestWrites);
  await page.reload(); await ready(page);
  const after = await page.evaluate(async () => ({ test: state.chapterTests["all:导论"], attempts: (await guestStore.attempts()).length }));
  assert.deepEqual(after, before);
});

test("optional assistant and feedback initialization failures do not prevent offline study", async (t) => {
  const ctx = await context(t); const page = await ctx.newPage(); const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/docs/index.html?fault=optional"); await ready(page);
  await page.evaluate(() => openChapter("导论", { bank: "all" }));
  await page.locator("#options .option").first().click();
  await page.evaluate(() => guestWrites);
  assert.ok(await page.locator("#question").textContent());
  assert.equal(await page.locator("#quiz-tutor-open").isVisible(), false);
  assert.deepEqual(errors, []);
});

test("wrong-book codes import a separate persistent practice set", async (t) => {
  const sender = await (await context(t)).newPage();
  await sender.goto(origin + "/docs/index.html");
  await ready(sender);
  const ids = await sender.evaluate(() => {
    const items = questions.filter((item) => requiresAnswer(item.id) && sharedQuestionId(item.id) === item.id).slice(0, 2);
    state.history[items[0].id] = { wrong: true };
    state.history[items[1].id] = { wrong: false };
    showTab("wrong");
    return items.map((item) => item.id);
  });
  await sender.locator("#wrong-share").click();
  await sender.locator("#wrong-share-dialog[open]").waitFor();
  const code = await sender.locator("#wrong-share-code").inputValue();
  assert.match(code, /^XQ1-/);
  await sender.locator("#wrong-share-dialog button").last().click();
  await sender.locator(".chapter-review-start").click();
  assert.deepEqual(await sender.evaluate(() => state.session.ids), [ids[0]]);

  const recipient = await (await context(t)).newPage();
  await recipient.goto(origin + "/docs/index.html");
  await ready(recipient);
  await recipient.evaluate(() => showTab("wrong"));
  await recipient.locator("#wrong-import").click();
  await recipient.locator("#wrong-share-code").fill(code);
  await recipient.locator("#wrong-share-save").click();
  await recipient.waitForFunction(() => document.querySelector("#wrong-share-status").textContent.includes("已导入 1 道题"));
  await recipient.reload();
  await ready(recipient);
  await recipient.evaluate(() => showTab("wrong"));
  await recipient.locator("#wrong-imported-list button").click();
  assert.deepEqual(await recipient.evaluate(() => state.session.ids), [ids[0]]);
  assert.deepEqual(await recipient.evaluate(() => Object.keys(state.history)), []);
});

test("every chapter starts its own first round and only its missed questions advance", async (t) => {
  const page = await (await context(t)).newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/docs/index.html");
  await ready(page);
  const fixture = await page.evaluate(async () => {
    const chapter = "第一章";
    const bank = "sizheng";
    const pool = chapterQuestions(chapter, bank).filter(({ id }) => requiresAnswer(id));
    const ids = pool.filter(({ type }) => type === "单选").slice(0, 4).map(({ id }) => id);
    const sameBank = chapterQuestions("第二章", bank).find(({ id, type }) => requiresAnswer(id) && type === "单选").id;
    const keys = new Set(pool.map(({ id }) => sharedQuestionId(id)));
    const otherBank = chapterQuestions(chapter, "xuexitong").find(({ id }) => requiresAnswer(id) && !keys.has(sharedQuestionId(id))).id;
    const later = pool.find(({ id, type }) => type === "单选" && !ids.includes(id)).id;
    const oldReview = { sid: "wrong-book:all:", ids: [...ids, sameBank], mode: "practice", index: 1,
      results: {}, selected: [],
      bankScope: "all", wrongBookReview: true, wrongBookRound: 1 };
    await guestStore.commit([
      ...pool.map(({ id, answer }) => ["history", sharedQuestionId(id), { wrong: ids.includes(id), selected: answer }]),
      ["history", sharedQuestionId(otherBank), { wrong: true }],
      ["history", sharedQuestionId(sameBank), { wrong: true }],
      ["star", sameBank, true],
      ["note", sameBank, "保留的笔记"],
      ["draft", oldReview.sid, oldReview],
      ["session", "resume", oldReview],
    ]);
    await restoreGuestState();
    return { chapter, bank, ids, sameBank, otherBank, later };
  });
  const bank = page.locator("#wrong-bank");
  const chapter = page.locator(`[data-review-chapter="${fixture.chapter}"]`);
  const startChapter = chapter.locator(".chapter-review-start");
  const chapterDetails = chapter.locator(".chapter-review-detail");
  const startSecondChapter = page.locator('[data-review-chapter="第二章"] .chapter-review-start');
  const review = page.locator("#library-start");
  const retry = page.locator("#retry");
  const back = page.locator("#back");
  const openWrongBook = async () => {
    await page.locator('#mobile-tabs [data-study-tab="wrong"]').click();
    await bank.selectOption(fixture.bank);
  };
  const roundIds = () => page.evaluate(() => state.session.ids);

  assert.equal(await page.locator("#resume").isVisible(), false, "a legacy whole-book draft does not surface as the route resume");
  await openWrongBook();
  assert.equal(await page.locator("#wrong-book-review").count(), 0);
  assert.match(await startSecondChapter.textContent(), /开始第 1 轮（1 道）/);
  assert.match(await startChapter.textContent(), /开始第 1 轮（4 道）/);
  await startChapter.click();
  assert.deepEqual(await roundIds(), fixture.ids);
  assert.match(await page.locator("#quiz-completion").textContent(), /第 1 轮 · 已答 0 \/ 4/);

  const answer = (correct, advance = true) => page.evaluate(({ right, advance }) => {
    const item = current();
    const letters = right ? item.answer : [Object.keys(item.options).find((letter) => !item.answer.includes(letter))];
    for (const letter of letters) choose(letter);
    if (!questionResult(state.session, item.id)) document.getElementById("submit").click();
    if (advance) moveQuestion(1);
  }, { right: correct, advance });
  await answer(true);
  await back.click();
  assert.match(await review.textContent(), /继续第 1 轮（1\/4）/);
  await page.locator("#library-back").click();
  assert.match(await startChapter.textContent(), /继续第 1 轮（1\/4）/);
  await startSecondChapter.click();
  assert.deepEqual(await roundIds(), [fixture.sameBank]);
  assert.match(await page.locator("#quiz-completion").textContent(), /第 1 轮 · 已答 0 \/ 1/);
  await back.click();
  await page.locator("#library-back").click();
  await bank.selectOption("xuexitong");
  await startChapter.click();
  assert.deepEqual(await roundIds(), [fixture.otherBank]);
  await back.click();
  await page.locator("#library-back").click();
  await bank.selectOption(fixture.bank);
  await startChapter.click();
  assert.equal(await page.evaluate(() => current().id), fixture.ids[1]);
  await answer(false);
  await answer(true);
  await answer(false, false);
  assert.match(await page.locator("#quiz-completion").textContent(), /还错 2 道，即将进入下一轮/);
  await page.evaluate((id) => { state.history[sharedQuestionId(id)].review = false; }, fixture.ids[3]);
  await page.waitForFunction(() => state.session.wrongBookRound === 2);
  assert.deepEqual(await roundIds(), [fixture.ids[1], fixture.ids[3]], "round grading retains every missed question despite a changed library marker");

  // An unrelated answer and reload must not restart the chapter review.
  await back.click();
  await page.evaluate((id) => {
    start([id], "practice");
    const item = current();
    choose(Object.keys(item.options).find((letter) => !item.answer.includes(letter)));
    submit();
    return guestWrites;
  }, fixture.later);
  await page.reload();
  await ready(page);
  await openWrongBook();
  assert.match(await startChapter.textContent(), /继续第 2 轮（0\/2）/);
  await chapterDetails.click();
  assert.match(await review.textContent(), /继续第 2 轮（0\/2）/);
  await review.click();
  assert.deepEqual(await roundIds(), [fixture.ids[1], fixture.ids[3]]);
  await answer(false);
  await answer(true, false);
  await page.waitForFunction(() => state.session.wrongBookRound === 3);
  assert.deepEqual(await roundIds(), [fixture.ids[1]]);
  await answer(true);
  assert.equal(await page.locator("#result-title").textContent(), "本轮错题已清空");
  assert.equal(await retry.isVisible(), false);
  assert.deepEqual(await page.locator("#result-wrong-history li").allTextContents(),
    ["原始错题 4 道", "第 1 轮后剩 2 道", "第 2 轮后剩 1 道", "第 3 轮后剩 0 道"]);
  const snapshots = [fixture.ids, [fixture.ids[1], fixture.ids[3]], [fixture.ids[1]], []];
  const dialog = page.locator("#wrong-round-questions");
  for (const [index, expected] of snapshots.entries()) {
    await page.locator("#result-wrong-history button").nth(index).click();
    assert.equal(await dialog.isVisible(), true);
    assert.deepEqual(await dialog.locator("[data-question-id]").evaluateAll((buttons) => buttons.map((button) => button.dataset.questionId)), expected);
    await dialog.getByRole("button", { name: "返回", exact: true }).click();
  }
  await page.locator("#again").click();
  assert.deepEqual(await page.locator("#chapter-wrong-history li").allTextContents(),
    ["原始错题 4 道", "第 1 轮后剩 2 道", "第 2 轮后剩 1 道", "第 3 轮后剩 0 道"]);
  assert.match(await review.textContent(), /开始第 1 轮（1 道）/);
  await review.click();
  assert.deepEqual(await roundIds(), [fixture.later]);
  await answer(true);
  assert.equal(await page.locator("#result-title").textContent(), `${fixture.chapter} · 已通过`);
  assert.equal(await page.locator("#result").getAttribute("data-review-cleared"), "true");
  await page.locator("#again").click();
  assert.match(await page.locator('#chapter-study-steps [data-status="passed"]').last().textContent(), /错题复练已通过/);
  assert.equal(await review.isVisible(), false);

  const replay = page.getByRole("button", { name: "重刷本章", exact: true });
  await replay.click();
  assert.deepEqual(await roundIds(), fixture.ids, "replay always starts from the original chapter set");
  assert.match(await page.locator("#quiz-completion").textContent(), /第 1 轮 · 已答 0 \/ 4/);
  const replaySid = await page.evaluate(() => state.session.sid);
  await answer(true);
  await back.click();
  await replay.click();
  assert.notEqual(await page.evaluate(() => state.session.sid), replaySid, "two replays have independent drafts");
  assert.deepEqual(await roundIds(), fixture.ids);
  await answer(false);
  for (let i = 1; i < fixture.ids.length; i++) await answer(true);
  assert.deepEqual(await roundIds(), [fixture.ids[0]]);
  await answer(true);
  await page.locator("#again").click();
  await page.evaluate(() => guestWrites);
  await page.reload();
  await ready(page);
  await openWrongBook();
  await chapterDetails.click();
  assert.equal(await page.locator("#chapter-review-run-title").textContent(), "第 4 次复练");
  assert.deepEqual(await page.locator("#chapter-wrong-history li").allTextContents(),
    ["原始错题 4 道", "第 1 轮后剩 1 道", "第 2 轮后剩 0 道"]);
  const originalRun = page.locator("#chapter-review-previous details").nth(0);
  await originalRun.locator("summary").click();
  for (const [index, expected] of snapshots.entries()) {
    await originalRun.locator("ol button").nth(index).click();
    assert.deepEqual(await dialog.locator("[data-question-id]").evaluateAll((buttons) => buttons.map((button) => button.dataset.questionId)), expected);
    await dialog.getByRole("button", { name: "返回", exact: true }).click();
  }
  const pausedRun = page.locator("#chapter-review-previous details").nth(2);
  await pausedRun.locator("summary").click();
  await pausedRun.getByRole("button", { name: "继续第 1 轮（1/4）" }).click();
  assert.equal(await page.evaluate(() => state.session.sid), replaySid);
  assert.equal(await page.evaluate(() => current().id), fixture.ids[1]);
  for (let i = 1; i < fixture.ids.length; i++) await answer(true);
  await page.locator("#again").click();

  const cancel = page.getByRole("button", { name: "撤销本次复练", exact: true });
  const previousCounts = await page.locator("#chapter-wrong-history li").allTextContents();
  const previousSid = await page.evaluate(() => state.session.sid);
  await replay.click();
  const cancelledSid = await page.evaluate(() => state.session.sid);
  await back.click();
  assert.equal(await cancel.isVisible(), true);
  await cancel.click();
  assert.equal(await cancel.isVisible(), false);
  assert.deepEqual(await page.locator("#chapter-wrong-history li").allTextContents(), previousCounts);
  await page.evaluate(() => guestWrites);
  await page.reload();
  await ready(page);
  await openWrongBook();
  await chapterDetails.click();
  assert.equal(await page.evaluate(({ chapter, bank, cancelledSid, previousSid }) => {
    const sids = wrongBookReviews(chapter, bank).map(({ sid }) => sid);
    return !sids.includes(cancelledSid) && sids.includes(previousSid);
  }, { chapter: fixture.chapter, bank: fixture.bank, cancelledSid, previousSid }), true);
  assert.deepEqual(await page.locator("#chapter-wrong-history li").allTextContents(), previousCounts);
  await replay.click();
  await answer(true);
  await back.click();
  assert.equal(await cancel.isVisible(), false, "an answered replay cannot be cancelled");
  await review.click();
  for (let i = 1; i < fixture.ids.length; i++) await answer(true);
  await page.locator("#again").click();

  await page.locator("#library-back").click();
  assert.equal(await chapter.getAttribute("data-passed"), "true");
  assert.equal(await startChapter.count(), 0);
  assert.match(await startSecondChapter.textContent(), /继续第 1 轮（0\/1）/);
  assert.deepEqual(await page.evaluate(({ sameBank, otherBank }) => ({
    otherWrong: inWrongLibrary(otherBank), otherChapterWrong: inWrongLibrary(sameBank),
    star: isStarred(sameBank), note: state.notes[sameBank],
  }), fixture), { otherWrong: true, otherChapterWrong: true, star: true, note: "保留的笔记" });
  assert.deepEqual(errors, []);
});

test("the original whole-book snapshot restores chapter questions and already graded first-round answers", async (t) => {
  const page = await (await context(t)).newPage();
  await page.goto(origin + "/docs/index.html");
  await ready(page);
  const fixture = await page.evaluate(async () => {
    const chapter = "新增（必刷）";
    const ids = chapterQuestions(chapter, "all").filter(({ type }) => type === "单选").slice(0, 4).map(({ id }) => id);
    const another = chapterQuestions("导论", "all").find(({ id }) => requiresAnswer(id)).id;
    const sid = crypto.randomUUID();
    const [correct, wrong] = ids;
    const draft = { sid, ids: [another, ...ids], mode: "practice", index: 3, selected: [], wrongBookReview: true,
      results: { [correct]: { correct: true, selected: byId.get(correct).answer }, [wrong]: { correct: false, selected: ["B"] } } };
    await guestStore.commit([
      ...[...ids, another].map((id) => ["history", sharedQuestionId(id), { wrong: id !== correct }]),
      ["draft", sid, draft],
    ]);
    await restoreGuestState();
    showTab("wrong");
    return { chapter, ids, correct, wrong };
  });
  const card = page.locator(`[data-review-chapter="${fixture.chapter}"]`);
  assert.match(await page.locator("#library-count").textContent(), /原始 5 道 · 当前 4 道/);
  assert.match(await card.locator(".chapter-review-start").textContent(), /继续第 1 轮（2\/4）/);
  await card.locator(".chapter-review-start").click();
  assert.deepEqual(await page.evaluate(() => state.session.ids), fixture.ids);
  assert.equal(await page.evaluate(() => state.session.ids[state.session.index]), fixture.ids[2]);
  assert.deepEqual(await page.evaluate(({ correct, wrong }) => [state.session.results[correct].correct, state.session.results[wrong].correct], fixture),
    [true, false]);
  await page.locator("#back").click();
  assert.deepEqual(await page.locator("#chapter-wrong-history li").allTextContents(), ["原始错题 4 道"]);
  assert.equal(await page.locator("#wrong-restart-original").count(), 0);
  await page.locator("#chapter-wrong-history button").click();
  const dialog = page.locator("#wrong-round-questions");
  assert.deepEqual(await dialog.locator("[data-question-id]").evaluateAll((buttons) => buttons.map((button) => button.dataset.questionId)), fixture.ids);
  await dialog.locator("[data-question-id]").first().click();
  assert.equal(await page.locator("#history-question").isVisible(), true);
  assert.equal(await page.locator("#history-question-redo").isVisible(), false);
  await page.locator("#history-question-close").click();
  await dialog.getByRole("button", { name: "返回", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => state.session.ids), fixture.ids);
  assert.equal(await page.evaluate(() => Object.keys(state.session.results).length), 2);
  assert.equal(await page.evaluate((id) => historyEntry(id).wrong, fixture.correct), false);
});
