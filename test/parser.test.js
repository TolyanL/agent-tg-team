import test from "node:test";
import assert from "node:assert/strict";
import { parseUpdate, extractFiles, mentionedBotInCommand } from "../dist/parser.js";

const ctx = {
  botId: 100,
  botUsername: "target_bot",
  chatId: "-100123",
  command: "msg",
  peers: ["source_bot", "other_bot"],
};

function update(overrides = {}) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1700000000,
      chat: { id: -100123, type: "group" },
      from: { id: 200, is_bot: true, username: "source_bot" },
      text: "/msg@target_bot hello there",
      entities: [{ type: "bot_command", offset: 0, length: 15 }],
      ...overrides,
    },
  };
}

test("accepts command mention addressed to this bot and strips it", () => {
  const res = parseUpdate(update(), ctx);
  assert.equal(res.type, "message");
  assert.equal(res.message.text, "hello there");
  assert.equal(res.message.from_username, "source_bot");
  assert.equal(res.message.message_id, 10);
});

test("accepts reply to this bot's message", () => {
  const res = parseUpdate(
    update({
      text: "just a reply",
      entities: [],
      reply_to_message: {
        message_id: 7,
        from: { id: 100, is_bot: true, username: "target_bot" },
      },
    }),
    ctx,
  );
  assert.equal(res.type, "message");
  assert.equal(res.message.text, "just a reply");
  assert.equal(res.message.reply_to.message_id, 7);
});

test("ignores command addressed to another bot", () => {
  const res = parseUpdate(
    update({
      text: "/msg@other_bot hi",
      entities: [{ type: "bot_command", offset: 0, length: 14 }],
    }),
    ctx,
  );
  assert.equal(res.type, "ignore");
});

test("ignores unaddressed bot message", () => {
  const res = parseUpdate(update({ text: "broadcast to all bots", entities: [] }), ctx);
  assert.equal(res.type, "ignore");
});

test("ignores humans", () => {
  const res = parseUpdate(
    update({ from: { id: 300, is_bot: false, username: "human" }, entities: [] }),
    ctx,
  );
  assert.equal(res.type, "ignore");
});

test("ignores unknown bot when peers whitelist is set", () => {
  const res = parseUpdate(
    update({ from: { id: 400, is_bot: true, username: "stranger_bot" } }),
    ctx,
  );
  assert.equal(res.type, "ignore");
});

test("ignores own messages", () => {
  const res = parseUpdate(
    update({ from: { id: 100, is_bot: true, username: "target_bot" } }),
    ctx,
  );
  assert.equal(res.type, "ignore");
});

test("ignores messages from another chat", () => {
  const res = parseUpdate(update({ chat: { id: -999 } }), ctx);
  assert.equal(res.type, "ignore");
});

test("extracts caption command and files", () => {
  const res = parseUpdate(
    update({
      text: undefined,
      entities: undefined,
      caption: "/msg@target_bot see file",
      caption_entities: [{ type: "bot_command", offset: 0, length: 15 }],
      document: {
        file_id: "f1",
        file_unique_id: "u1",
        file_name: "report.pdf",
        mime_type: "application/pdf",
        file_size: 123,
      },
    }),
    ctx,
  );
  assert.equal(res.type, "message");
  assert.equal(res.message.text, "see file");
  assert.equal(res.message.files[0].name, "report.pdf");
  assert.equal(res.message.files[0].kind, "document");
});

test("extractFiles picks largest photo", () => {
  const files = extractFiles({
    photo: [
      { file_id: "small", file_size: 1 },
      { file_id: "large", file_size: 2 },
    ],
  });
  assert.equal(files.length, 1);
  assert.equal(files[0].file_id, "large");
});

test("mentionedBotInCommand is case-insensitive on username", () => {
  const span = mentionedBotInCommand(
    "/MSG@TARGET_BOT text",
    [{ type: "bot_command", offset: 0, length: 15 }],
    "target_bot",
  );
  assert.deepEqual(span, { start: 0, end: 15 });
});
