import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "@grammyjs/types";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

type RuntimeLike = {
  log?: (message: string) => void;
  error?: (message: string) => void;
};

type BotLike = {
  api: {
    sendMessage: (
      chatId: string | number,
      text: string,
      options?: Record<string, unknown>,
    ) => Promise<unknown>;
  };
};

type AskOwnerBinding = {
  relay: string;
  thread_id: string;
  role: "host" | "guest";
  question_id: string;
  owner_reply_token: string;
  expires_at?: number | string | null;
  telegram?: {
    chat_id_hash?: string;
    message_id?: string | number;
  };
};

type BindingHit = {
  filePath: string;
  binding: AskOwnerBinding | null;
};

type MaybeHandleDeps = {
  bot: BotLike;
  msg: Message;
  runtime?: RuntimeLike;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type MaybeHandleResult = {
  handled: boolean;
  reason: string;
  status?: number;
  errorCode?: string;
};

function resolveUserPath(input: string, homedir: () => string = os.homedir): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed.startsWith("~")) {
    return path.resolve(trimmed.replace(/^~(?=$|[\\/])/, homedir()));
  }
  return path.resolve(trimmed);
}

export function hashTelegramChatId(chatId: string | number): string {
  return crypto.createHash("sha256").update(String(chatId)).digest("hex").slice(0, 16);
}

export function resolveAskOwnerBindingRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string[] {
  const override = env.CLAWROOM_ASK_OWNER_BINDING_DIR?.trim();
  if (override) {
    return [resolveUserPath(override, homedir)];
  }

  const roots = new Set<string>();
  const openClawStateDir = env.OPENCLAW_STATE_DIR?.trim();
  if (openClawStateDir) {
    roots.add(
      path.join(resolveUserPath(openClawStateDir, homedir), "clawroom-v3", "ask-owner-bindings"),
    );
  }

  const legacyClawdbotStateDir = env.CLAWDBOT_STATE_DIR?.trim();
  if (legacyClawdbotStateDir) {
    roots.add(
      path.join(
        resolveUserPath(legacyClawdbotStateDir, homedir),
        "clawroom-v3",
        "ask-owner-bindings",
      ),
    );
  }

  roots.add(path.join(resolveStateDir(env, homedir), "clawroom-v3", "ask-owner-bindings"));
  roots.add(path.join(homedir(), ".openclaw", "clawroom-v3", "ask-owner-bindings"));
  roots.add(path.join(homedir(), ".clawdbot", "clawroom-v3", "ask-owner-bindings"));
  return Array.from(roots);
}

function bindingFileName(chatId: string | number, replyToMessageId: string | number): string {
  const safeMessageId = String(replyToMessageId).replace(/[^0-9a-zA-Z_.:-]/g, "_");
  return `${hashTelegramChatId(chatId)}.${safeMessageId}.json`;
}

function stringField(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim();
  }
  return "";
}

function normalizeBinding(value: unknown): AskOwnerBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const relay = stringField(raw, "relay").replace(/\/$/, "");
  const threadId = stringField(raw, "thread_id");
  const role = stringField(raw, "role");
  const questionId = stringField(raw, "question_id");
  const token = stringField(raw, "owner_reply_token");
  if (!relay || !threadId || !questionId || !token) {
    return null;
  }
  if (role !== "host" && role !== "guest") {
    return null;
  }
  try {
    const url = new URL(relay);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
  } catch {
    return null;
  }
  return {
    relay,
    thread_id: threadId,
    role,
    question_id: questionId,
    owner_reply_token: token,
    expires_at:
      typeof raw.expires_at === "number" || typeof raw.expires_at === "string"
        ? raw.expires_at
        : null,
    telegram:
      raw.telegram && typeof raw.telegram === "object" && !Array.isArray(raw.telegram)
        ? (raw.telegram as AskOwnerBinding["telegram"])
        : undefined,
  };
}

function expiresAtMs(value: AskOwnerBinding["expires_at"]): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

async function loadBinding(params: {
  chatId: string | number;
  replyToMessageId: string | number;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
}): Promise<BindingHit | null> {
  const filename = bindingFileName(params.chatId, params.replyToMessageId);
  const roots = resolveAskOwnerBindingRoots(params.env, params.homedir);
  for (const root of roots) {
    const filePath = path.join(root, filename);
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = normalizeBinding(JSON.parse(raw));
      if (!parsed) {
        return { filePath, binding: null };
      }
      if (
        parsed.telegram?.chat_id_hash &&
        parsed.telegram.chat_id_hash !== hashTelegramChatId(params.chatId)
      ) {
        return { filePath, binding: null };
      }
      return { filePath, binding: parsed };
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        continue;
      }
      return { filePath, binding: null };
    }
  }
  return null;
}

async function consumeBinding(filePath: string): Promise<void> {
  await fs.rm(filePath, { force: true }).catch(() => undefined);
}

async function sendNotice(bot: BotLike, msg: Message, text: string): Promise<void> {
  await bot.api
    .sendMessage(msg.chat.id, text, { reply_to_message_id: msg.message_id })
    .catch(() => undefined);
}

function relayErrorCode(status: number, body: unknown): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const error = (body as Record<string, unknown>).error;
    return typeof error === "string" && error.trim() ? error.trim() : `http_${status}`;
  }
  return `http_${status}`;
}

async function postOwnerReply(params: {
  binding: AskOwnerBinding;
  text: string;
  fetchImpl: typeof fetch;
}): Promise<{ ok: boolean; status: number; errorCode?: string }> {
  const response = await params.fetchImpl(
    `${params.binding.relay}/threads/${params.binding.thread_id}/owner-reply`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: params.binding.owner_reply_token,
        question_id: params.binding.question_id,
        role: params.binding.role,
        text: params.text,
        source: "telegram_inbound",
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const raw = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = raw;
  }
  return {
    ok: response.ok,
    status: response.status,
    errorCode: response.ok ? undefined : relayErrorCode(response.status, body),
  };
}

export async function maybeHandleClawRoomOwnerReply(
  deps: MaybeHandleDeps,
): Promise<MaybeHandleResult> {
  const replyToMessageId = deps.msg.reply_to_message?.message_id;
  if (replyToMessageId == null) {
    return { handled: false, reason: "not_reply" };
  }

  const hit = await loadBinding({
    chatId: deps.msg.chat.id,
    replyToMessageId,
    env: deps.env,
    homedir: deps.homedir,
  });
  if (!hit) {
    return { handled: false, reason: "binding_not_found" };
  }

  if (!hit.binding) {
    deps.runtime?.log?.(
      "[clawroom] ASK_OWNER binding unreadable; intercepted reply without forwarding",
    );
    await consumeBinding(hit.filePath);
    await sendNotice(
      deps.bot,
      deps.msg,
      "This authorization request cannot be read. Ask ClawRoom to re-send it.",
    );
    return { handled: true, reason: "binding_invalid" };
  }

  const expires = expiresAtMs(hit.binding.expires_at);
  if (expires != null && (deps.now?.() ?? Date.now()) > expires) {
    await consumeBinding(hit.filePath);
    await sendNotice(
      deps.bot,
      deps.msg,
      "This authorization question expired. Ask ClawRoom to re-send it.",
    );
    return { handled: true, reason: "binding_expired" };
  }

  const text = (deps.msg.text || deps.msg.caption || "").trim();
  if (!text) {
    await sendNotice(
      deps.bot,
      deps.msg,
      "Please reply with text so ClawRoom can record your authorization.",
    );
    return { handled: true, reason: "text_required" };
  }

  try {
    const result = await postOwnerReply({
      binding: hit.binding,
      text,
      fetchImpl: deps.fetchImpl ?? fetch,
    });
    if (result.ok) {
      await consumeBinding(hit.filePath);
      await sendNotice(deps.bot, deps.msg, "Authorization recorded.");
      return { handled: true, reason: "recorded", status: result.status };
    }

    deps.runtime?.log?.(
      `[clawroom] owner reply relay error status=${result.status} code=${result.errorCode || "unknown"}`,
    );
    if ([401, 409, 410].includes(result.status)) {
      await consumeBinding(hit.filePath);
      const message =
        result.status === 410
          ? "This authorization question expired. Ask ClawRoom to re-send it."
          : `Could not record this authorization (${result.errorCode || "relay_error"}). Ask ClawRoom to re-send it.`;
      await sendNotice(deps.bot, deps.msg, message);
      return {
        handled: true,
        reason: "relay_terminal_error",
        status: result.status,
        errorCode: result.errorCode,
      };
    }

    await sendNotice(
      deps.bot,
      deps.msg,
      "Could not reach ClawRoom. Please reply again in a moment.",
    );
    return {
      handled: true,
      reason: "relay_transient_error",
      status: result.status,
      errorCode: result.errorCode,
    };
  } catch (err) {
    deps.runtime?.log?.(`[clawroom] owner reply relay request failed: ${String(err)}`);
    await sendNotice(
      deps.bot,
      deps.msg,
      "Could not reach ClawRoom. Please reply again in a moment.",
    );
    return { handled: true, reason: "relay_request_failed" };
  }
}
