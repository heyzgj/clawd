import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "@grammyjs/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashTelegramChatId, maybeHandleClawRoomOwnerReply } from "./clawroom-owner-reply.js";

const tmpRoots: string[] = [];

function message(params: {
  chatId?: number;
  messageId?: number;
  text?: string;
  replyToMessageId?: number;
}): Message {
  return {
    message_id: params.messageId ?? 456,
    date: 1,
    chat: { id: params.chatId ?? 123, type: "private" },
    text: params.text,
    reply_to_message:
      params.replyToMessageId == null
        ? undefined
        : ({
            message_id: params.replyToMessageId,
            date: 1,
            chat: { id: params.chatId ?? 123, type: "private" },
          } as Message),
  } as Message;
}

async function makeBindingRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-clawroom-owner-reply-"));
  tmpRoots.push(root);
  return root;
}

async function writeBinding(
  root: string,
  params: {
    chatId?: number;
    replyToMessageId?: number;
    expiresAt?: number | string | null;
    role?: "host" | "guest";
  } = {},
): Promise<string> {
  const chatId = params.chatId ?? 123;
  const replyToMessageId = params.replyToMessageId ?? 99;
  const filePath = path.join(root, `${hashTelegramChatId(chatId)}.${replyToMessageId}.json`);
  await fs.writeFile(
    filePath,
    JSON.stringify({
      relay: "https://relay.example",
      thread_id: "t_123",
      role: params.role ?? "host",
      question_id: "q_123",
      owner_reply_token: "ort_123",
      expires_at: params.expiresAt ?? Date.now() + 60_000,
      telegram: {
        chat_id_hash: hashTelegramChatId(chatId),
        message_id: replyToMessageId,
      },
    }),
  );
  return filePath;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  await Promise.all(
    tmpRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("maybeHandleClawRoomOwnerReply", () => {
  it("passes through non-replies", async () => {
    const sendMessage = vi.fn();
    const fetchImpl = vi.fn();

    const result = await maybeHandleClawRoomOwnerReply({
      msg: message({ text: "hello" }),
      bot: { api: { sendMessage } },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({ handled: false, reason: "not_reply" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("passes through replies with no ASK_OWNER binding", async () => {
    const root = await makeBindingRoot();
    const sendMessage = vi.fn();
    const fetchImpl = vi.fn();

    const result = await maybeHandleClawRoomOwnerReply({
      msg: message({ text: "yes", replyToMessageId: 99 }),
      bot: { api: { sendMessage } },
      env: { CLAWROOM_ASK_OWNER_BINDING_DIR: root } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({ handled: false, reason: "binding_not_found" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("posts telegram inbound owner replies and consumes the binding", async () => {
    const root = await makeBindingRoot();
    const bindingPath = await writeBinding(root);
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    });

    const result = await maybeHandleClawRoomOwnerReply({
      msg: message({ text: "Approved at 75k", replyToMessageId: 99 }),
      bot: { api: { sendMessage } },
      env: { CLAWROOM_ASK_OWNER_BINDING_DIR: root } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({ handled: true, reason: "recorded", status: 200 });
    expect(fetchImpl).toHaveBeenCalledWith("https://relay.example/threads/t_123/owner-reply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "ort_123",
        question_id: "q_123",
        role: "host",
        text: "Approved at 75k",
        source: "telegram_inbound",
      }),
      signal: expect.any(AbortSignal),
    });
    expect(sendMessage).toHaveBeenCalledWith(123, "Authorization recorded.", {
      reply_to_message_id: 456,
    });
    await expect(fs.stat(bindingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("intercepts expired bindings without forwarding to relay or main agent", async () => {
    const root = await makeBindingRoot();
    const bindingPath = await writeBinding(root, { expiresAt: Date.now() - 1 });
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn();

    const result = await maybeHandleClawRoomOwnerReply({
      msg: message({ text: "Approved", replyToMessageId: 99 }),
      bot: { api: { sendMessage } },
      env: { CLAWROOM_ASK_OWNER_BINDING_DIR: root } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => Date.now(),
    });

    expect(result).toEqual({ handled: true, reason: "binding_expired" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      123,
      "This authorization question expired. Ask ClawRoom to re-send it.",
      { reply_to_message_id: 456 },
    );
    await expect(fs.stat(bindingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
