import test from "node:test";
import assert from "node:assert/strict";
import {
  DENIED_API_METHODS,
  MEDIA_METHODS,
  buildPollParams,
  isChatScopedMethod,
  isDeniedApiMethod,
} from "../dist/bot-api.js";

test("denies poller-conflicting and session-killing Bot API methods", () => {
  for (const method of ["getUpdates", "setWebhook", "close", "logOut", "GETUPDATES"]) {
    assert.equal(isDeniedApiMethod(method), true, method);
  }
  assert.equal(isDeniedApiMethod("sendMessage"), false);
  assert.equal(isDeniedApiMethod("sendPoll"), false);
  assert.equal(isDeniedApiMethod("getChat"), false);
  assert.deepEqual(DENIED_API_METHODS, ["getupdates", "setwebhook", "close", "logout"]);
});

test("identifies chat-scoped methods for default chat_id injection", () => {
  for (const method of ["sendMessage", "sendPoll", "editMessageText", "deleteMessage", "pinChatMessage", "setMessageReaction", "createForumTopic", "stopPoll"]) {
    assert.equal(isChatScopedMethod(method), true, method);
  }
  for (const method of ["getChat", "getMe", "getFile", "getChatMember", "getChatAdministrators"]) {
    assert.equal(isChatScopedMethod(method), false, method);
  }
});

test("maps media kinds to Bot API methods", () => {
  assert.equal(MEDIA_METHODS.photo, "sendPhoto");
  assert.equal(MEDIA_METHODS.video, "sendVideo");
  assert.equal(MEDIA_METHODS.document, "sendDocument");
  assert.equal(MEDIA_METHODS.voice, "sendVoice");
  assert.equal(MEDIA_METHODS.video_note, "sendVideoNote");
});

test("builds modern sendPoll parameters", () => {
  const params = buildPollParams(
    {
      question: "Pick one",
      options: ["A", "B"],
      type: "quiz",
      is_anonymous: false,
      correct_option_ids: [1],
      explanation: "because",
      reply_to: 42,
      open_period: 60,
    },
    "-100123",
  );
  assert.deepEqual(params, {
    chat_id: "-100123",
    question: "Pick one",
    options: [{ text: "A" }, { text: "B" }],
    type: "quiz",
    is_anonymous: false,
    correct_option_ids: [1],
    explanation: "because",
    open_period: 60,
    reply_parameters: { message_id: 42 },
  });
  assert.equal("allows_multiple_answers" in params, false);
});
