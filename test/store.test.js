import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../dist/store.js";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tg-team-test-"));
  return { store: new Store(dir), dir };
}

const msg = (id, from = "source_bot", text = "hi") => ({
  chat_id: "-100123",
  message_id: id,
  from_id: 200,
  from_username: from,
  date: 1700000000 + id,
  text,
  files: [],
  reply_to: null,
});

test("deduplicates incoming messages by chat_id+message_id", () => {
  const { store } = tempStore();
  const first = store.insertMessage(msg(1));
  assert.equal(typeof first, "number");
  assert.equal(store.insertMessage(msg(1)), null);
  const second = store.insertMessage(msg(2));
  assert.equal(typeof second, "number");
  assert.ok(second > first);
  store.close();
});

test("cursor controls unread messages and history is read-only", () => {
  const { store } = tempStore();
  store.insertMessage(msg(1, "a_bot", "one"));
  store.insertMessage(msg(2, "b_bot", "two"));
  assert.equal(store.unreadCount(), 2);
  const unread = store.listUnread(10);
  assert.equal(unread.length, 2);
  store.setCursor(unread[0].seq);
  assert.equal(store.unreadCount(), 1);
  assert.equal(store.history({ limit: 10 }).length, 2);
  assert.equal(store.history({ peer: "@a_bot", limit: 10 }).length, 1);
  assert.equal(store.latestFromPeer("b_bot").message_id, 2);
  store.close();
});

test("lease is exclusive and released", () => {
  const { store } = tempStore();
  assert.equal(store.tryAcquireLease("owner-a", process.pid, 60_000), true);
  assert.equal(store.tryAcquireLease("owner-b", process.pid, 60_000), false);
  store.releaseLease("owner-a");
  assert.equal(store.tryAcquireLease("owner-b", process.pid, 60_000), true);
  store.close();
});

test("lease with dead pid can be taken over", () => {
  const { store } = tempStore();
  store.tryAcquireLease("dead-owner", 99999999, 60_000);
  assert.equal(store.tryAcquireLease("new-owner", process.pid, 60_000), true);
  store.close();
});
