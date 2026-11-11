// 段階1の中継サーバー。
// ブラウザには API キーを渡さず、このサーバーだけが Claude API を呼ぶ。
// 自分の PC の中だけで使う前提なので 127.0.0.1 でだけ待ち受ける。

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, "public");
const PORT = Number(process.env.PORT ?? 3000);
const MODEL = process.env.MODEL ?? "claude-opus-5-5";

// 従量課金の歯止め（設計メモ 5章）
const MAX_HISTORY_MESSAGES = 20; // 送る会話履歴は直近20件まで
const MAX_CHARS_PER_MESSAGE = 4000; // 1発言あたりの文字数上限
const MAX_OUTPUT_TOKENS = 4096; // 1回の返答の上限

const SYSTEM_PROMPT = `あなたは、はにわ専用のAIアシスタントです。画面上のキャラクターとして、音声で会話しています。

- 返答は読み上げられます。話し言葉で、短く（ふだんは1〜3文）答えてください。
- 見出し・箇条書き・表・絵文字・URLなど、読み上げで不自然になる書式は使わないでください。
- ユーザーの発言は音声認識の結果なので、聞き間違いが混ざることがあります。意味が通らないときや固有名詞が怪しいときは、推測で進めずに短く聞き返してください。
- 今の段階では、会話だけができます。ファイル操作・送信・予約などの実作業はまだできないので、頼まれたら「まだできない」と正直に伝えてください。`;

const client = new Anthropic(); // ANTHROPIC_API_KEY を環境変数から読む

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

async function serveStatic(req, res) {
  const urlPath = new URL(req.url, "http://localhost").pathname;
  const rel = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath)] ?? "application/octet-stream",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("request too large");
  }
  return JSON.parse(raw);
}

// ブラウザから来た履歴を検証して、API に送れる形に整える
function sanitizeHistory(input) {
  if (!Array.isArray(input)) throw new Error("messages must be an array");
  const msgs = input
    .filter(
      (m) =>
        m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim() !== "",
    )
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS_PER_MESSAGE) }))
    .slice(-MAX_HISTORY_MESSAGES);
  // 先頭は user から始める
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") {
    throw new Error("last message must be from the user");
  }
  return msgs;
}

async function handleChat(req, res) {
  let messages;
  try {
    messages = sanitizeHistory((await readJson(req)).messages);
  } catch (err) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: String(err.message ?? err) }));
    return;
  }

  // 返答を1行1JSON（NDJSON）で少しずつ返す
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  try {
    const stream = client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages,
        // 雑談中心なので low。速さと料金を優先。
        output_config: { effort: "low" },
        // 安全判定で断られたとき、サーバー側で別モデルに引き継ぐ
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal: controller.signal },
    );

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        send({ type: "text", text: event.delta.text });
      }
    }

    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      send({ type: "text", text: "ごめんなさい、その内容にはお答えできません。" });
    } else if (final.stop_reason === "max_tokens") {
      send({ type: "text", text: "（長くなったので、ここで止めました）" });
    }
    const u = final.usage;
    console.log(
      `[usage] model=${final.model} in=${u.input_tokens} cache_read=${u.cache_read_input_tokens ?? 0} out=${u.output_tokens}`,
    );
    send({ type: "done", usage: { input: u.input_tokens, output: u.output_tokens } });
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error("[chat error]", err);
    let message = "エラーが起きました。";
    if (err instanceof Anthropic.AuthenticationError) {
      message = "API キーが正しくないようです。.env を確認してください。";
    } else if (err instanceof Anthropic.RateLimitError) {
      message = "混み合っているか、利用上限に達しました。少し待ってから試してください。";
    } else if (err instanceof Anthropic.APIConnectionError) {
      message = "Claude API に接続できませんでした。ネット接続を確認してください。";
    } else if (err instanceof Anthropic.APIError) {
      message = `API エラー（${err.status ?? "不明"}）が起きました。`;
    }
    send({ type: "error", message });
  } finally {
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/chat") return handleChat(req, res);
  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405).end();
});

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn("注意: ANTHROPIC_API_KEY が設定されていません。.env.example を .env にコピーしてキーを入れてください。");
}

server.listen(PORT, "127.0.0.1", () => {
  console.log(`起動しました → http://localhost:${PORT}  （モデル: ${MODEL}）`);
  console.log("Chrome か Edge で開いてください（音声認識が使えるブラウザ）。");
});
