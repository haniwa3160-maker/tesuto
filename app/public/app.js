// 段階1：声で話せる＋キャラクターが反応する対話アプリ（ブラウザ側）
// 音声認識・読み上げはブラウザ標準の機能（Web Speech API）を使う。

const $ = (id) => document.getElementById(id);
const characterEl = $("character");
const statusEl = $("status");
const interimEl = $("interim");
const logEl = $("log");
const micBtn = $("mic");
const textForm = $("text-form");
const textInput = $("text-input");
const ttsToggle = $("opt-tts");

// ---------- キャラクターの状態 ----------
// 段階2以降で "working"（作業中）と "confirming"（確認待ち）を足す予定。
const STATE_LABEL = {
  idle: "待機中",
  listening: "聞いています…",
  thinking: "考えています…",
  speaking: "話しています",
  error: "うまくいきませんでした",
};
let state = "idle";
let errorTimer = null;

function setState(next, label) {
  state = next;
  characterEl.dataset.state = next;
  statusEl.textContent = label ?? STATE_LABEL[next];
  micBtn.setAttribute("aria-pressed", String(next === "listening"));
  micBtn.querySelector(".mic-label").textContent = next === "listening" ? "止める" : "話す";
  clearTimeout(errorTimer);
  if (next === "error") errorTimer = setTimeout(() => setState("idle"), 4000);
}

// ---------- 会話ログ ----------
const history = []; // { role: "user" | "assistant", content: string }

function addBubble(role, text) {
  logEl.querySelector(".empty")?.remove();
  const li = document.createElement("li");
  li.className = role;
  li.textContent = text;
  logEl.appendChild(li);
  li.scrollIntoView({ block: "end", behavior: "smooth" });
  return li;
}

function showEmpty() {
  logEl.innerHTML = "";
  const li = document.createElement("li");
  li.className = "empty";
  li.textContent = "「話す」を押して話しかけてみてください。";
  logEl.appendChild(li);
}
showEmpty();

$("clear").addEventListener("click", () => {
  interrupt();
  history.length = 0;
  showEmpty();
  setState("idle");
});

// ---------- 読み上げ（文字 → 声） ----------
const synth = window.speechSynthesis;
let jaVoice = null;
function pickVoice() {
  const voices = synth?.getVoices() ?? [];
  const ja = voices.filter((v) => v.lang?.toLowerCase().startsWith("ja"));
  // 自然な声（Google / Microsoft のオンライン音声）を優先
  jaVoice = ja.find((v) => /Google|Natural|Online/i.test(v.name)) ?? ja[0] ?? null;
}
if (synth) {
  pickVoice();
  synth.addEventListener?.("voiceschanged", pickVoice);
}

let speakQueue = 0; // 読み上げ待ち＋読み上げ中の文の数
let replyStreaming = false;

function cleanForSpeech(text) {
  return text
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[#*_`>|~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function speak(sentence) {
  const text = cleanForSpeech(sentence);
  if (!text || !synth || !ttsToggle.checked) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "ja-JP";
  if (jaVoice) u.voice = jaVoice;
  u.rate = 1.1;
  speakQueue++;
  u.onstart = () => setState("speaking");
  u.onend = u.onerror = () => {
    speakQueue = Math.max(0, speakQueue - 1);
    maybeIdle();
  };
  synth.speak(u);
}

// 返答が全部届いて、読み上げも終わったら待機に戻る
function maybeIdle() {
  if (!replyStreaming && speakQueue === 0 && (state === "speaking" || state === "thinking")) {
    setState("idle");
  }
}

// 届いた文字を「。」「！」「？」や改行で区切って、1文ずつ読み上げる
function makeSentenceSplitter(onSentence) {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk;
      let m;
      while ((m = buf.match(/^[\s\S]*?[。！？!?\n]+/))) {
        onSentence(m[0]);
        buf = buf.slice(m[0].length);
      }
    },
    flush() {
      if (buf.trim()) onSentence(buf);
      buf = "";
    },
  };
}

// ---------- Claude への送信 ----------
let current = null; // 進行中の返答 { controller, reply, bubble }

async function sendToClaude(text) {
  history.push({ role: "user", content: text });
  addBubble("user", text);
  setState("thinking");

  const me = { controller: new AbortController(), reply: "", bubble: addBubble("assistant", "") };
  current = me;
  const splitter = makeSentenceSplitter(speak);
  replyStreaming = true;

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history }),
      signal: me.controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`サーバーエラー（${res.status}）`);

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === "text") {
          me.reply += ev.text;
          me.bubble.textContent = me.reply;
          me.bubble.scrollIntoView({ block: "end" });
          splitter.push(ev.text);
          if (!ttsToggle.checked) setState("speaking");
        } else if (ev.type === "error") {
          throw new Error(ev.message);
        }
      }
    }
    splitter.flush();
    if (me.reply) history.push({ role: "assistant", content: me.reply });
    else me.bubble.remove();
  } catch (err) {
    if (me.controller.signal.aborted) return; // 中断の後始末は interrupt() で済んでいる
    me.bubble.remove();
    history.pop(); // 失敗した発言は履歴から外す（言い直しやすく）
    addBubble("error", err.message || "エラーが起きました。");
    setState("error");
    return;
  } finally {
    if (current === me) {
      current = null;
      replyStreaming = false;
    }
  }
  maybeIdle();
}

// 返答の途中で話しかけられたとき：ここまでの返答を履歴に残して止める
function interrupt() {
  if (current) {
    const { controller, reply, bubble } = current;
    current = null;
    controller.abort();
    if (reply) history.push({ role: "assistant", content: reply + "（中断）" });
    else bubble.remove(); // 返答前なら、発言だけ残して次の発言と続けて送る
  }
  synth?.cancel();
  speakQueue = 0;
  replyStreaming = false;
}

// ---------- 音声認識（声 → 文字） ----------
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recog = null;
let finalText = "";

if (!Recognition) {
  $("support").hidden = false;
  micBtn.disabled = true;
} else {
  recog = new Recognition();
  recog.lang = "ja-JP";
  recog.interimResults = true;
  recog.continuous = false; // 話し終わって少し黙ると自動で区切る

  recog.onstart = () => {
    finalText = "";
    interimEl.textContent = "";
    setState("listening");
  };
  recog.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    interimEl.textContent = finalText + interim;
  };
  recog.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted") return;
    const msg =
      e.error === "not-allowed"
        ? "マイクの使用が許可されていません。アドレスバーの鍵マークから許可してください。"
        : `音声認識のエラー：${e.error}`;
    addBubble("error", msg);
    setState("error");
  };
  recog.onend = () => {
    const text = finalText.trim();
    interimEl.textContent = "";
    if (text) sendToClaude(text);
    else if (state === "listening") setState("idle");
  };
}

function toggleListening() {
  if (!recog) return;
  if (state === "listening") {
    recog.stop();
    return;
  }
  interrupt(); // 話している途中でも、話しかけたら止めて聞く
  try {
    recog.start();
  } catch {
    /* すでに開始中 */
  }
}

micBtn.addEventListener("click", toggleListening);
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || document.activeElement === textInput) return;
  e.preventDefault();
  toggleListening();
});

textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = textInput.value.trim();
  if (!text) return;
  textInput.value = "";
  interrupt();
  sendToClaude(text);
});
