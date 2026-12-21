import { chats, logActivity, memoryPromptBlock, messages, withTenant } from "@inferazo/db";
import { chatWithFallback, type FallbackAttempt, fallbackNote } from "@inferazo/models";
import { TOP_K } from "@inferazo/rag";
import { and, asc, eq } from "drizzle-orm";
import { askContextLine, askTimeZone, withAskContext } from "./ask-context";
import { type ChatMessage, type ChatResult, chatWithUsage, PgSpendMeterFactory } from "./ask-deps";
import { type AnswerKind, answer, type ChatMode, isChatMode, needsGeneral } from "./chat-modes";
import { chatTitle } from "./chats";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { learnFromMessage, learningOn, recallForQuestion, withMemoryBlock } from "./memory";
import { type ResolvedModel, resolveModelChain } from "./models";
import { deepResearch, type ResearchStep, StoppedError, type WebAnswer, type WebDeps, webAnswer } from "./research";
import { type SearchChain, searchChain } from "./search-providers";
import { db, embedder, vectorStore } from "./services";
import { assertTrialActive, getSettings } from "./tenants";
import { readPage, searchWeb, WebSearchError } from "./web-search";
import { logWebActivity, WEB_OFF, WEB_UNAVAILABLE, webSearchUrl } from "./web-settings";

export const MAX_QUESTION_CHARS = 4000;
/** Code chats take pasted code: up to 16,000 characters a message. */
export const MAX_CODE_CHARS = 16_000;
export const ANSWER_MAX_TOKENS = 700;

export interface AskInput {
  question: string;
  chatId?: string;
  /** documents | general | documents_first. A new chat starts in it; on an existing chat it applies from this
   *  question on. Omitted: the chat's own mode, or documents for a new chat. */
  mode?: string;
  /** Search the web for this question and answer from the pages read, with links (the "Web" toggle). */
  web?: boolean;
  /** Deep research: plan sub-questions, search and read several pages, write a cited report. */
  research?: boolean;
  /** The person's model for this message (a model option id among those the use allows); omitted = the default. */
  model?: string;
  /** The browser's IANA time zone: the answer is told the current date and time in it (else the workspace's). */
  timeZone?: string;
  /** The browser's language (Accept-Language), for web searches whose question language the model didn't give. */
  language?: string;
}

export const GENERAL_OFF = "Your workspace admin has turned off general chat. Ask about your documents instead.";
export const CODE_OFF = "Your workspace admin has turned off general chat, which includes the coding chat.";
export const CODE_SWITCH = "A code chat stays a code chat. Start a new chat in the Chat tab.";

export const IMPORTED_READ_ONLY =
  "This chat was imported from another assistant and is read-only. Start a new chat to ask.";

/** Own chats only: "Your chats · only you see them". */
export async function getOwnChat(ctx: TenantContext, chatId: string) {
  const [c] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(chats)
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chatId), eq(chats.userId, ctx.userId))),
  );
  if (!c) throw new HttpError(404, "Not found");
  return c;
}

/** Streaming Ask: answer text as it arrives; "reset" when a second model call replaces the first (Documents first). */
export type AskEvent = { type: "delta"; text: string } | { type: "reset" } | { type: "step"; step: ResearchStep };

export async function ask(
  ctx: TenantContext,
  input: AskInput,
  onEvent?: (e: AskEvent) => void,
  /** Stop (Deep research): aborted when the person presses Stop or the request goes away. */
  signal?: AbortSignal,
) {
  const question = (input.question ?? "").trim();
  if (!question) throw new HttpError(400, "Ask a question");
  if (input.mode === "code" ? question.length > MAX_CODE_CHARS : question.length > MAX_QUESTION_CHARS) {
    throw new HttpError(
      413,
      input.mode === "code" ? "Messages up to 16,000 characters" : "Questions up to 4,000 characters",
    );
  }
  if (input.mode !== undefined && !isChatMode(input.mode)) throw new HttpError(400, "Unknown chat mode");

  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  assertTrialActive(settings);
  const webKind = input.research ? "research" : input.web ? "web" : null;
  const searchUrl = webKind ? webSearchUrl(settings) : null;
  let webChain: SearchChain | null = null;
  if (webKind) {
    if (input.mode === "code") throw new HttpError(400, "Web search is not offered in code chats");
    if (!settings.allowWebSearch) throw new HttpError(403, WEB_OFF, "web_search_off");
    // The workspace's hosted search services first (Settings → Web search), then our SearXNG.
    webChain = await searchChain(ctx.tenantId, searchUrl ? (q, o) => searchWeb(searchUrl, q, o) : null);
    if (!webChain.available) throw new HttpError(503, WEB_UNAVAILABLE, "web_search_unavailable");
  }

  // Chat: an existing one of mine, or a new one.
  let chatId = input.chatId;
  let history: ChatMessage[] = [];
  let mode: ChatMode;
  if (chatId) {
    const chat = await getOwnChat(ctx, chatId);
    // A chat imported from another assistant is history only: it takes no questions and never reaches a model.
    if (chat.importedFrom) throw new HttpError(409, IMPORTED_READ_ONLY, "chat_imported");
    mode = (input.mode as ChatMode | undefined) ?? (isChatMode(chat.mode) ? chat.mode : "documents");
    // Code chats live in the Code tab and other chats in the Chat tab: neither switches to the other.
    if ((chat.mode === "code") !== (mode === "code")) throw new HttpError(400, CODE_SWITCH, "mode_switch");
    // With general chat off, a General or Documents-first chat is read-only and no question may ask for those modes.
    if (!settings.allowGeneralChat && (needsGeneral(mode) || (isChatMode(chat.mode) && needsGeneral(chat.mode)))) {
      throw new HttpError(403, mode === "code" ? CODE_OFF : GENERAL_OFF, "general_chat_off");
    }
    const prior = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select({ role: messages.role, content: messages.content })
        .from(messages)
        .where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.chatId, chatId as string)))
        .orderBy(asc(messages.createdAt)),
    );
    history = prior.map((m) => ({ role: m.role as ChatMessage["role"], content: m.content }));
    if (mode !== chat.mode) {
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .update(chats)
          .set({ mode })
          .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chatId as string))),
      );
    }
  } else {
    mode = (input.mode as ChatMode | undefined) ?? "documents";
    if (!settings.allowGeneralChat && needsGeneral(mode)) {
      throw new HttpError(403, mode === "code" ? CODE_OFF : GENERAL_OFF, "general_chat_off");
    }
    chatId = crypto.randomUUID();
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.insert(chats).values({
        id: chatId as string,
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        title: chatTitle(question),
        mode,
      }),
    );
  }

  // The same model routing (ZDR on Inferazo Cloud), spend metering and cap for every mode. Code chats ask the
  // Model sources rules for the "code" use (an onprem OpenRouter source must allow it).
  const use = mode === "code" ? "code" : "ask";
  /** The models to try in order: the main one (or the person's pick), then the admin's backups for this use. */
  let chain: ResolvedModel[] | undefined;
  /** The model that wrote the answer, and the ones skipped on the way (timeouts, errors, empty answers). */
  let resolved: ResolvedModel | undefined;
  const skipped: FallbackAttempt[] = [];
  /** Every model call of this question, for the activity log (also when Deep research is stopped part way). */
  const calls: ChatResult[] = [];
  /** One model call: the workspace's source for this use, metered against the cap when it is OpenRouter. */
  /** Every call is told the current date and time (the person's zone, else the workspace's). */
  const contextLine = askContextLine(new Date(), askTimeZone(input.timeZone, settings.timezone));
  const callModel = async (
    prompt: ChatMessage[],
    opts: { maxTokens: number; temperature: number; noThinking?: boolean },
    onDelta?: (text: string) => void,
  ) => {
    chain ??= await withTenant(db(), ctx.tenantId, (tx) =>
      resolveModelChain(tx, ctx.tenantId, settings, use, input.model || null),
    );
    const req = { messages: withAskContext(prompt, contextLine), ...opts, ...(onDelta ? { onDelta } : {}) };
    const out = await chatWithFallback(
      chain,
      (r) =>
        chatWithUsage(
          {
            provider: r.provider,
            meter: PgSpendMeterFactory(),
            tenantId: ctx.tenantId,
            pricing: r.pricing,
            metered: r.metered,
            who: { userId: ctx.userId },
          },
          req,
        ),
      {
        describe: (r) => ({ model: r.model, source: r.sourceName }),
        // A backup starts over: the text the failed model streamed is cleared first.
        onSwitch: (from) => {
          ctx.log.warn("model fallback", { model: from.model, reason: from.reason });
          if (onDelta && onEvent) onEvent({ type: "reset" });
        },
        signal,
      },
    );
    const result = out.result;
    resolved = out.target;
    skipped.push(...out.skipped);
    calls.push(result);
    ctx.log.info("model call", {
      model: result.model,
      source: resolved.sourceName,
      chat_mode: mode,
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      cost_usd: result.usage.costUsd,
    });
    return result;
  };
  // Memory: the person's own relevant memories go into the prompt as background (lib/server/memory.ts).
  const recalled = await recallForQuestion(ctx, settings, question).catch(() => []);
  const memoryBlock = memoryPromptBlock(recalled);
  const startedAt = Date.now();
  const webDeps: WebDeps = {
    search: (q, o) => (webChain as SearchChain).search(q, o),
    read: (url) => readPage(url, { allowPrivate: process.env.WEB_READER_ALLOW_PRIVATE === "1", signal }),
    chat: (prompt, opts) => {
      if (opts.final && onEvent) onEvent({ type: "reset" });
      // Query writing and research plans go to search engines: no memories in them, and no thinking.
      return callModel(
        opts.plan ? prompt : withMemoryBlock(prompt, memoryBlock),
        { maxTokens: opts.maxTokens, temperature: opts.temperature, ...(opts.plan ? { noThinking: true } : {}) },
        opts.final && onEvent ? (text: string) => onEvent({ type: "delta", text }) : undefined,
      );
    },
    ...(input.language ? { language: input.language } : {}),
    onStep: onEvent ? (step) => onEvent({ type: "step", step }) : undefined,
    signal,
  };
  let web: WebAnswer | null = null;
  if (webKind) {
    try {
      web =
        webKind === "research" ? await deepResearch(question, webDeps) : await webAnswer(question, history, webDeps);
    } catch (e) {
      if (e instanceof StoppedError || signal?.aborted) {
        await logWebActivity(
          ctx,
          settings,
          chatId as string,
          mode,
          use,
          "research.stopped",
          question,
          calls,
          {
            seconds: Math.round((Date.now() - startedAt) / 1000),
            ...(webChain ? { search_calls: webChain.calls } : {}),
          },
          !input.chatId,
        );
        throw new HttpError(499, "Stopped. Nothing was saved.", "stopped");
      }
      if (e instanceof WebSearchError) throw new HttpError(502, e.message, "web_search_failed");
      throw e;
    }
  }
  const out = web
    ? {
        content: web.content,
        kind: webKind as AnswerKind,
        citations: web.citations,
        results: calls,
        sourcesFound: web.pagesRead,
      }
    : await answer(
        mode,
        question,
        history,
        {
          // Retrieve from this tenant's vectors only. General mode never calls this.
          retrieve: async (q) => {
            const [qv] = await embedder().embed([q]);
            return qv ? await vectorStore().search(ctx.tenantId, qv, TOP_K) : [];
          },
          chat: async (prompt, opts) => {
            if (onEvent) onEvent({ type: "reset" });
            return callModel(
              withMemoryBlock(prompt, memoryBlock),
              opts,
              onEvent ? (text: string) => onEvent({ type: "delta", text }) : undefined,
            );
          },
        },
        ANSWER_MAX_TOKENS,
      );
  const modelName = resolved?.model ?? null;
  const note = modelName ? fallbackNote(modelName, skipped) : null;

  const assistantId = crypto.randomUUID();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const now = Date.now();
    await tx.insert(messages).values([
      {
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        chatId: chatId as string,
        role: "user",
        content: question,
        createdAt: new Date(now),
      },
      {
        id: assistantId,
        tenantId: ctx.tenantId,
        chatId: chatId as string,
        role: "assistant",
        content: out.content,
        citations: out.citations,
        model: modelName,
        answerKind: out.kind,
        memoryIds: recalled.map((m) => m.id),
        fallbackNote: note,
        createdAt: new Date(now + 1),
      },
    ]);
    await tx
      .update(chats)
      .set({ updatedAt: new Date() })
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chatId as string)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "ask.question",
      targetType: "chat",
      targetId: chatId,
      detail: {
        mode,
        answer: out.kind,
        sources_found: out.sourcesFound,
        citations: out.citations.length,
        ...(recalled.length > 0 ? { memories_used: recalled.length } : {}),
      },
      promptText: settings.logPromptText ? question : null,
    });
    if (web) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: webKind === "research" ? "research.report" : "search.web",
        targetType: "chat",
        targetId: chatId,
        detail: {
          searches: web.searches,
          pages_read: web.pagesRead,
          ...(webChain ? { search_calls: webChain.calls } : {}),
          ...(webChain && Object.keys(webChain.failures).length > 0 ? { search_failures: webChain.failures } : {}),
          citations: web.citations.length,
          seconds: Math.round((Date.now() - startedAt) / 1000),
        },
        promptText: settings.logPromptText ? question : null,
      });
    }
    for (const s of skipped) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.fallback",
        targetType: "chat",
        targetId: chatId,
        detail: { use, failed_model: s.model, reason: s.reason, answered_by: modelName },
      });
    }
    for (const result of calls) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "chat",
        targetId: chatId,
        detail: { use, mode, provider: result.provider ?? null },
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        costUsd: result.usage.costUsd ?? 0,
      });
    }
  });

  // After the answer is saved: propose memories from the person's message, only when they turned it on. Not awaited,
  // so the answer is never slower; a failure is logged and dropped.
  if (await learningOn(ctx, settings).catch(() => false)) {
    void learnFromMessage(ctx, chatId as string, question, callModel, (r) =>
      withTenant(db(), ctx.tenantId, (tx) =>
        logActivity(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          actorEmail: ctx.email,
          action: "model.call",
          targetType: "chat",
          targetId: chatId,
          detail: { use: "memory", mode, provider: r.provider ?? null },
          model: r.model,
          promptTokens: r.usage.promptTokens,
          completionTokens: r.usage.completionTokens,
          costUsd: r.usage.costUsd ?? 0,
        }),
      ),
    );
  }

  return {
    chatId,
    mode,
    /** A checker model is set: the route runs it after the answer (lib/server/answer-check.ts). */
    checkPending: Boolean(settings.checkerModel) && mode !== "code" && !!modelName,
    message: {
      id: assistantId,
      role: "assistant",
      content: out.content,
      citations: out.citations,
      model: modelName,
      answerKind: out.kind,
      fallbackNote: note,
      memories: recalled.map((m) => ({ id: m.id, text: m.text })),
    },
  };
}
