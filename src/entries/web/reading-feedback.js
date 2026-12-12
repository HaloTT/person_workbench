import { workspaceFetch } from "./workspace-request.js";
import { noteReference } from "../../video-notes/note-reference.js";

const feedbackPanel = document.getElementById("reading-feedback");
const findFeedback = name => feedbackPanel.querySelector("[data-feedback-" + name + "]");
const feedbackStatus = findFeedback("status");
const feedbackError = findFeedback("error");
const feedbackReload = findFeedback("reload");
const feedbackSignIn = findFeedback("sign-in");
const feedbackContent = findFeedback("content");
const readState = findFeedback("read-state");
const readButton = findFeedback("read");
const quizState = findFeedback("quiz-state");
const prepareButton = findFeedback("prepare");
const questionList = findFeedback("questions");
let quizPoll;

function element(tag, value, classes) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (classes) node.className = classes;
  return node;
}

function showMessage(node, message) {
  node.textContent = message;
  node.hidden = !message;
}

async function feedbackRequest(input) {
  const options = input ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  } : {};
  const response = await workspaceFetch(feedbackPanel.dataset.endpoint, { ...options, cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data?.questions)) {
    throw Object.assign(new Error(data?.error?.message || "暂时无法读取或保存反馈，请重试。"), { status: response.status });
  }
  return data;
}

function feedbackProblem(error, output = feedbackError) {
  if (error.status === 401) {
    clearTimeout(quizPoll);
    feedbackContent.hidden = true;
    feedbackSignIn.hidden = false;
    showMessage(feedbackError, "");
    return;
  }
  showMessage(output, error instanceof TypeError ? "暂时无法连接到工作台，请重试。" : error.message);
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function renderReadState({ read_at }) {
  readButton.dataset.read = String(Boolean(read_at));
  readButton.textContent = read_at ? "撤销已读" : "标为已读";
  readState.textContent = read_at ? "已读 · " + dateFormat.format(read_at) : "阅读状态待记录";
}

function timestamp(seconds) {
  const milliseconds = Math.round(seconds * 1000);
  const whole = Math.floor(milliseconds / 1000);
  const fields = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .slice(whole < 3600 ? 1 : 0).map(value => String(value).padStart(2, "0"));
  const decimals = milliseconds % 1000;
  if (decimals > 0) fields[fields.length - 1] += "." + String(decimals).padStart(3, "0").replace(/0+$/, "");
  return fields.join(":");
}

function sourceJump(start, end) {
  const transcript = document.getElementById("transcript");
  const rows = transcript?.querySelectorAll(".transcript-line[data-start][data-end]") || [];
  const row = [...rows].find(item => Number(item.dataset.start) < end && Number(item.dataset.end) > start);
  if (!row) return null;
  const button = element("button", "定位逐字稿");
  button.type = "button";
  button.addEventListener("click", () => {
    const hash = noteReference({ start, end }, "");
    if (location.hash === hash) window.dispatchEvent(new Event("hashchange"));
    else location.hash = hash;
  });
  return button;
}

function answeredQuestion(question) {
  const { answer, options } = question;
  const result = element("div", "", "feedback-result");
  result.dataset.correct = String(answer.correct);
  result.tabIndex = -1;
  result.append(element("strong", answer.correct ? "回答正确" : "答错了，待复习"));
  result.append(element("p", "你的答案：" + options[answer.choice]));
  if (!answer.correct) result.append(element("p", "正确答案：" + options[answer.correct_choice]));
  result.append(element("p", answer.explanation));
  const { start, end, quote } = answer.evidence;
  result.append(element("div", "依据 · " + timestamp(start) + "–" + timestamp(end), "time"));
  result.append(element("blockquote", quote));
  const jump = sourceJump(start, end);
  if (jump) result.append(jump);
  return result;
}

function questionCard(question) {
  const card = element("fieldset", "", "feedback-question");
  card.tabIndex = -1;
  card.append(element("legend", question.prompt));
  card.append(element("p", [question.topic, question.goal_title].filter(Boolean).join(" · "), "feedback-meta"));
  if (question.answer) {
    card.append(answeredQuestion(question));
    return card;
  }

  const form = element("form");
  const choices = element("div", "", "feedback-options");
  const submit = element("button", "提交答案", "feedback-primary");
  submit.type = "submit";
  submit.disabled = true;
  const errorLine = element("p", "", "feedback-error");
  errorLine.setAttribute("role", "alert");
  errorLine.hidden = true;
  for (const [index, option] of question.options.entries()) {
    const label = element("label");
    const input = element("input");
    input.type = "radio";
    input.name = "choice";
    input.value = String(index);
    label.append(input, element("span", option));
    choices.append(label);
  }
  form.append(choices, submit, errorLine);
  form.addEventListener("change", () => { submit.disabled = false; });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const option = form.querySelector("input:checked");
    if (!option || submit.disabled || card.disabled) return;
    card.disabled = true;
    showMessage(errorLine, "");
    try {
      const data = await feedbackRequest({ action: "answer", question_id: question.id, choice: Number(option.value) });
      const scored = data.questions.find(entry => entry.id === question.id);
      if (!scored?.answer) throw new Error("这次答题还没有保存，请重试。");
      const next = questionCard(scored);
      card.replaceWith(next);
      next.querySelector(".feedback-result").focus();
    } catch (error) {
      feedbackProblem(error, errorLine);
    } finally {
      card.disabled = false;
    }
  });
  card.append(form);
  return card;
}

function renderQuiz({ prepared, preparing, prepare_error, questions }) {
  clearTimeout(quizPoll);
  prepareButton.hidden = prepared || preparing;
  prepareButton.disabled = Boolean(preparing);
  quizState.classList.toggle("feedback-error", Boolean(prepare_error));
  if (preparing) {
    quizState.textContent = "正在根据笔记生成自测题…";
    quizPoll = setTimeout(pollQuiz, 2000);
    return;
  }

  if (prepare_error) {
    quizState.textContent = typeof prepare_error === "string" ? prepare_error : prepare_error.message || "自测题生成失败，请重试。";
  } else if (prepared) {
    quizState.textContent = questions.length
      ? "提交答案后，作答结果和原文依据会保存到知识库。"
      : "这篇笔记的原文依据不足，暂时没有可用的自测题。";
  } else {
    quizState.textContent = "可以根据这篇笔记生成几道题，检查自己对内容的理解。";
  }

  questionList.replaceChildren(...questions.map(questionCard));
  if (document.activeElement === quizState) {
    const target = questionList.querySelector("fieldset") || (prepare_error && prepareButton);
    target?.focus?.();
  }
}

async function pollQuiz() {
  try {
    const data = await feedbackRequest();
    showMessage(feedbackError, "");
    renderQuiz(data);
  } catch (error) {
    feedbackProblem(error);
    if (error.status !== 401) quizPoll = setTimeout(pollQuiz, 4000);
  }
}

async function loadFeedback() {
  showMessage(feedbackStatus, "正在加载阅读反馈…");
  showMessage(feedbackError, "");
  feedbackReload.hidden = true;
  feedbackSignIn.hidden = true;
  try {
    const data = await feedbackRequest();
    renderReadState(data);
    renderQuiz(data);
    feedbackContent.hidden = false;
  } catch (error) {
    feedbackProblem(error);
    feedbackReload.hidden = error.status === 401;
  } finally {
    showMessage(feedbackStatus, "");
  }
}

feedbackReload.addEventListener("click", loadFeedback);
window.addEventListener("pageshow", event => {
  if (event.persisted && !feedbackSignIn.hidden) window.location.reload();
});
readButton.addEventListener("click", async () => {
  readButton.disabled = true;
  showMessage(feedbackError, "");
  try {
    renderReadState(await feedbackRequest({ action: "read", read: readButton.dataset.read !== "true" }));
  } catch (error) {
    feedbackProblem(error);
  } finally {
    readButton.disabled = false;
  }
});

prepareButton.addEventListener("click", async () => {
  prepareButton.disabled = true;
  quizState.classList.remove("feedback-error");
  quizState.textContent = "正在根据笔记生成自测题…";
  quizState.focus({ preventScroll: true });
  showMessage(feedbackError, "");
  try {
    renderQuiz(await feedbackRequest({ action: "prepare" }));
  } catch (error) {
    prepareButton.disabled = false;
    quizState.textContent = "可以再次生成自测题。";
    feedbackProblem(error);
    if (document.activeElement === quizState) prepareButton.focus();
  }
});

void loadFeedback();
