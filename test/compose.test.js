import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CAPTION_LENGTH,
  planCaption,
  planTextParts,
  mentionPrefix,
  splitText,
} from "../dist/compose.js";

test("mention prefix format", () => {
  assert.equal(mentionPrefix("msg", "@Target_Bot"), "/msg@target_bot");
});

test("reply mode sends plain chunks without prefix", () => {
  const parts = planTextParts({
    text: "hello",
    command: "msg",
    target: "target_bot",
    useReply: true,
    replyTo: 77,
  });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].text, "hello");
  assert.equal(parts[0].replyTo, 77);
  assert.equal(parts[0].entities, undefined);
});

test("mention mode prefixes text and attaches bot_command entity", () => {
  const parts = planTextParts({
    text: "hello",
    command: "msg",
    target: "target_bot",
    useReply: false,
  });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].text, "/msg@target_bot hello");
  assert.deepEqual(parts[0].entities, [{ type: "bot_command", offset: 0, length: 15 }]);
});

test("long text is split into bounded mention-addressed chunks", () => {
  const text = ("word ".repeat(2000)).trim();
  const parts = planTextParts({
    text,
    command: "msg",
    target: "target_bot",
    useReply: false,
    maxLen: 500,
  });
  assert.ok(parts.length > 5);
  for (const part of parts) {
    assert.ok(part.text.length <= 500, `chunk too long: ${part.text.length}`);
    assert.ok(part.text.startsWith("/msg@target_bot "));
    assert.equal(part.entities[0].length, 15);
  }
  const joined = parts.map((p) => p.text.slice(16)).join(" ");
  assert.equal(joined.replace(/\s+/g, " "), text.replace(/\s+/g, " "));
});

test("splitText does not split surrogate pairs", () => {
  const text = "a".repeat(9) + "😀" + "b".repeat(20);
  const chunks = splitText(text, 10);
  assert.equal(chunks[0], "a".repeat(9));
  assert.equal(chunks.join(""), text);
});

test("caption respects 1024 limit and carries command mention", () => {
  const text = "x".repeat(5000);
  const cap = planCaption({ text, command: "msg", target: "target_bot", useReply: false });
  assert.ok(cap.caption.length <= MAX_CAPTION_LENGTH);
  assert.ok(cap.caption.startsWith("/msg@target_bot "));
  assert.ok(cap.rest.length > 0);
  assert.equal(cap.part.length + cap.rest.length, 5000);
});

test("caption in reply mode has no mention and may be undefined", () => {
  const empty = planCaption({ text: "", command: "msg", target: "target_bot", useReply: true });
  assert.equal(empty.caption, undefined);
  const short = planCaption({ text: "note", command: "msg", target: "target_bot", useReply: true });
  assert.equal(short.caption, "note");
  assert.equal(short.rest, "");
});

test("mention-only caption is produced when text is empty", () => {
  const cap = planCaption({ text: "", command: "msg", target: "target_bot", useReply: false });
  assert.equal(cap.caption, "/msg@target_bot");
  assert.deepEqual(cap.entities, [{ type: "bot_command", offset: 0, length: 15 }]);
});
