import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, senderIsOwner, normalizeUsername } from "../dist/config.js";

const baseEnv = {
  TG_BOT_TOKEN: "123456:fake-token",
  TG_CHAT_ID: "-1001234567890",
  HOME: "/tmp",
};

test("parses comma/space separated chat ids and keeps the first as primary", () => {
  const cfg = loadConfig({
    ...baseEnv,
    TG_CHAT_ID: "-100123, -100456  @MyGroup",
  });
  assert.deepEqual(cfg.chatIds, ["-100123", "-100456", "@mygroup"]);
});

test("supports TG_CHAT_IDS alias and deduplicates entries", () => {
  const cfg = loadConfig({
    ...baseEnv,
    TG_CHAT_ID: "-100123",
    TG_CHAT_IDS: "-100123, 5056802898, @mygroup, @MYGROUP",
  });
  assert.deepEqual(cfg.chatIds, ["-100123", "5056802898", "@mygroup"]);
});

test("requires at least one chat id", () => {
  assert.throws(() => loadConfig({ TG_BOT_TOKEN: "123:abc", HOME: "/tmp" }), /TG_CHAT_ID is required/);
});

test("parses owners by numeric id and username and matches case-insensitively", () => {
  const cfg = loadConfig({ ...baseEnv, TG_OWNER: "5056802898, @T0lyanTheGreat" });
  assert.deepEqual(cfg.owners, { ids: [5056802898], usernames: ["t0lyanthegreat"] });
  assert.equal(senderIsOwner(cfg.owners, { id: 5056802898 }), true);
  assert.equal(senderIsOwner(cfg.owners, { id: 1, username: "T0lyanTheGreat" }), true);
  assert.equal(senderIsOwner(cfg.owners, { id: 1, username: "someone" }), false);
  assert.equal(normalizeUsername("@T0lyanTheGreat"), "t0lyanthegreat");
});
