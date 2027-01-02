// Isolated JSON-RPC simulator. Never start a real CLI or contact a provider.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import assert from "node:assert/strict";
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.180.0");
  process.exit(0);
}
const send = (value) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const record = (value) =>
  appendFileSync(process.env.HUB_FIXTURE_LOG, value + "\n");
const threadId = "fixture-thread",
  turnId = "fixture-turn";
const event = (method, params) =>
  send({ method, params: { threadId, turnId, ...params } });
const limits = (usedPercent) => ({
  limitId: "codex",
  planType: "plus",
  primary: {
    usedPercent: 12,
    windowDurationMins: 300,
    resetsAt: Number(process.env.HUB_RESET) - 200000,
  },
  secondary: {
    usedPercent,
    windowDurationMins: 10080,
    resetsAt: Number(process.env.HUB_RESET),
  },
});
const flow = process.env.HUB_FIXTURE_FLOW;
let ended = false,
  followed = false;
function finish(status) {
  assert(!ended);
  ended = true;
  record(status);
  event("turn/completed", { turn: { id: turnId, status } });
}
let started = false,
  steered = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params: p, id, result } = JSON.parse(line);
  const reply = (result = {}) => send({ id, result });
  if (method === "initialize") reply({ userAgent: "fixture" });
  else if (method === "model/list")
    reply({
      data: [
        {
          id: "fixture",
          model: "fixture",
          displayName: "Simulation",
          inputModalities: ["text"],
        },
      ],
    });
  else if (method === "account/read")
    reply({
      account: {
        type: "chatgpt",
        planType: "plus",
        email: "sample@example.org",
      },
    });
  else if (method === "account/rateLimits/read")
    reply({ rateLimits: limits(25) });
  else if (["thread/start", "thread/resume"].includes(method)) {
    assert.equal(p.sandbox, "read-only");
    record("read-only");
    reply({ thread: { id: threadId }, model: "fixture" });
  } else if (method === "turn/start") {
    if (started) {
      assert(["queue", "replace"].includes(flow));
      assert(ended && !followed);
      followed = true;
      assert.equal(p.threadId, threadId);
      assert.equal(p.input[0].text, "Next verified turn");
      const next = "fixture-second";
      record("follow-up");
      reply({ turn: { id: next } });
      event("turn/started", { turnId: next, turn: { id: next } });
      event("item/agentMessage/delta", {
        turnId: next,
        itemId: "second",
        delta: "Confirmed follow-up.",
      });
      setTimeout(
        () =>
          event("turn/completed", {
            turnId: next,
            turn: { id: next, status: "completed" },
          }),
        600,
      );
      continue;
    }
    assert.equal(started, false);
    assert.equal(p.threadId, threadId);
    assert.equal(p.sandboxPolicy.type, "readOnly");
    assert.equal(p.sandboxPolicy.networkAccess, false);
    assert.equal(p.input.length, 1);
    assert(p.input[0].text.includes("Use the attached local path references."));
    assert(p.input[0].text.includes("żółć notes.txt"));
    assert(p.input[0].text.includes("test folder"));
    assert(p.input[0].text.includes("sample #2.txt"));
    assert(!p.input[0].text.includes("Do not copy this content."));
    assert(!p.input[0].text.includes("Additional fixture content"));
    started = true;
    record("start with local reference");
    reply({ turn: { id: turnId } });
    event("turn/started", { turn: { id: turnId } });
    event("item/agentMessage/delta", {
      itemId: "intro",
      delta: "Simulation · Reviewing the fixture. Choose your report settings.",
    });
    setTimeout(
      () =>
        send({
          method: "item/tool/requestUserInput",
          id: 765,
          params: {
            threadId,
            turnId,
            itemId: "q",
            isBlocking: true,
            questions: [
              {
                id: "scope",
                header: "Scope",
                question: "Which files should the report cover?",
                options: [
                  {
                    label: "Changed files",
                    description: "Only the current diff",
                  },
                  { label: "Project", description: "All tracked files" },
                  { label: "Tests", description: "Test fixtures only" },
                ],
              },
              {
                id: "format",
                header: "Format",
                question: "Which format do you prefer?",
                options: [{ label: "Markdown" }, { label: "Plain text" }],
              },
            ],
          },
        }),
      300,
    );
  } else if (id === 765 && !method) {
    assert.deepEqual(result.answers, {
      scope: { answers: ["Changed files"] },
      format: { answers: ["Markdown"] },
    });
    record("answers");
    if (flow === "live") {
      event("account/rateLimits/updated", { rateLimits: limits(27) });
    }
    if (flow === "queue") setTimeout(() => finish("completed"), 2800);
    event("serverRequest/resolved", { requestId: 765 });
    event("item/agentMessage/delta", {
      itemId: "response",
      delta: "\nI’ll prepare a Markdown summary of changed files.",
    });
  } else if (method === "turn/steer") {
    assert.equal(p.threadId, threadId);
    assert.equal(p.expectedTurnId, turnId);
    assert.equal(p.input[0].text, "Focus on tests");
    assert.equal(steered, false);
    steered = true;
    record("steer");
    reply({ turnId });
    event("item/agentMessage/delta", {
      itemId: "later",
      delta: "\nI’ll focus the report on test changes.",
    });
    for (let i = 1; i <= 5; i++)
      setTimeout(() => {
        const total = {
          inputTokens: i * 800,
          cachedInputTokens: i * 400,
          outputTokens: i * 200,
          reasoningOutputTokens: i * 50,
          totalTokens: i * 1000,
        };
        event("thread/tokenUsage/updated", {
          tokenUsage: { total, last: total, modelContextWindow: 128000 },
        });
        event("account/rateLimits/updated", {
          rateLimits: limits(flow === "live" ? Math.max(27, 25 + i) : 25 + i),
        });
      }, i * 800);
  } else if (method === "turn/interrupt") {
    assert.deepEqual(p, { threadId, turnId });
    record("interrupt");
    reply();
    setTimeout(() => {
      if (flow !== "timeout") finish("interrupted");
    }, 450);
  } else if (method && id != null) reply();
}
