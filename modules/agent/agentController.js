import { PIIDetectionError } from 'langchain';
import { Command } from '@langchain/langgraph';
import { AppError, asyncHandler } from '../../middelWares/errorMiddleware.js';
import logger from '../../utils/logger.js';
import { AgentUnavailableError, getAgent } from './runtime.js';

// A thread belongs to whoever started it: the signed-in user's id (or "guest") is part of the
// stored key, so a thread id alone never opens someone else's conversation.
const threadKey = (req) => `${req.user?._id ?? 'guest'}:${req.body?.threadId ?? req.params.threadId}`;

const contextOf = (req) => ({
    userId: req.user?._id ? String(req.user._id) : null,
    userName: req.user?.userName ?? null,
    phone: req.user?.phone ?? null,
    language: req.body?.language === 'en' ? 'en' : 'ar',
});

// recursionLimit counts graph steps, and every middleware hook is a step: it is only a backstop,
// set high enough that the model/tool call limits in agent.js stop a turn first.
// runName, tags and metadata label the run in a tracer (LangSmith, when LANGSMITH_TRACING=true):
// nothing personal goes there, only what helps to group and filter turns.
const runConfig = (req) => ({
    configurable: { thread_id: threadKey(req), signedIn: Boolean(req.user?._id) },
    context: contextOf(req),
    recursionLimit: 100,
    runName: 'saknly-agent-turn',
    tags: ['saknly-agent', req.body?.decisions ? 'resume' : 'message'],
    metadata: { language: contextOf(req).language, signedIn: Boolean(req.user?._id) },
});

const userMessage = (req) => ({ messages: [{ role: 'user', content: req.body.message }] });

const textOf = (message) =>
    typeof message.content === 'string'
        ? message.content
        : (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('');

const typeOf = (message) => message._getType?.() ?? message.type;

/** Maps an agent failure to what the user is told, and the HTTP status. */
const FAILURES = {
    pii: { ar: 'من فضلك ما تكتبش أرقام كروت في المحادثة', en: 'Please don\'t share card numbers in the chat' },
    unavailable: { ar: 'المساعد غير متاح دلوقتي', en: 'The assistant is not available right now' },
    failed: { ar: 'المساعد ماقدرش يرد دلوقتي. حاول تاني بعد شوية.', en: 'The assistant could not answer right now. Try again in a moment' },
};

/** The status and a short message in the user's language; the cause is logged, never shown. */
const failureOf = (error, language = 'en') =>
{
    if (error instanceof PIIDetectionError) return { status: 400, message: FAILURES.pii[language] };
    logger.warn(`Agent failed: ${error.message}`);
    return error instanceof AgentUnavailableError
        ? { status: 503, message: FAILURES.unavailable[language] }
        : { status: 503, message: FAILURES.failed[language] };
};

const unavailable = (error, req, next) =>
{
    const { status, message } = failureOf(error, contextOf(req).language);
    return next(new AppError(message, status));
};

// The call-limit middleware ends a runaway turn with its own English diagnostic as the last AI
// message; the user gets a short apology in their language instead.
const STOPPED_BY_LIMIT = /^(Model|Tool) call limits? exceeded/i;
const limitReply = {
    ar: 'معلش، ماقدرتش أوصل لإجابة المرة دي. ممكن توضح طلبك أكتر أو تجرب بحث أبسط؟',
    en: "Sorry, I couldn't get to an answer this time. Could you rephrase or try a simpler search?",
};

/** The approval the thread is waiting for (an action the agent proposed), or null. */
const pendingApprovalOf = (snapshot) =>
{
    const request = (snapshot?.tasks ?? []).flatMap((task) => task.interrupts ?? []).map((i) => i.value).find((v) => v?.actionRequests);
    if (!request) return null;
    return { actions: request.actionRequests.map(({ name, args }) => ({ name, args })) };
};

/**
 * The response for one turn, from the thread's state after it: the reply, the cards, the draft,
 * and the approval it waits for. `from` is the index of the turn's first message (a resumed turn
 * continues after the messages it had before; a new turn starts after the user's message).
 */
const turnMessages = (snapshot, from) =>
{
    const messages = snapshot?.values?.messages ?? [];
    let start = from;
    if (start === undefined)
    {
        start = messages.length - 1;
        while (start >= 0 && typeOf(messages[start]) !== 'human') start -= 1;
        start += 1;
    }
    return messages.slice(start);
};

/**
 * One structured log line per turn: how long it took, which tools ran, the tokens used and how it
 * ended. The cheap, always-on trace; LangSmith (LANGSMITH_TRACING) has every step when enabled.
 */
const logTurn = (req, snapshot, from, startedAt, outcome) =>
{
    const turn = turnMessages(snapshot, from);
    const tools = turn.flatMap((m) => (typeOf(m) === 'ai' ? (m.tool_calls ?? []).map((c) => c.name) : []));
    const tokens = turn.reduce((sum, m) => sum + (m.usage_metadata?.total_tokens ?? 0), 0);
    logger.info(`agent turn ${JSON.stringify({
        ms: Date.now() - startedAt,
        outcome,
        kind: req.body?.decisions ? 'resume' : 'message',
        tools,
        modelCalls: turn.filter((m) => typeOf(m) === 'ai').length,
        tokens,
        language: contextOf(req).language,
        signedIn: Boolean(req.user?._id),
    })}`);
};

const turnResult = (req, snapshot, from) =>
{
    const state = snapshot?.values ?? {};
    const turn = turnMessages(snapshot, from);
    const attachments = turn.filter((m) => typeOf(m) === 'tool' && m.artifact).map((m) => m.artifact);
    const lastText = [...turn].reverse().map((m) => (typeOf(m) === 'ai' ? textOf(m).trim() : '')).find(Boolean) ?? '';
    const reply = STOPPED_BY_LIMIT.test(lastText) ? limitReply[contextOf(req).language] : lastText;
    return {
        success: true,
        threadId: req.body.threadId,
        reply,
        attachments,
        listingDraft: state.listingDraft ?? {},
        pendingApproval: pendingApprovalOf(snapshot),
    };
};

/** What a request runs: the user's new message, or the user's decisions on a pending approval. */
const inputOf = (req) => (req.body.decisions
    ? new Command({ resume: { decisions: req.body.decisions.map(({ type, message }) => (type === 'reject' && message ? { type, message } : { type })) } })
    : userMessage(req));

/**
 * Checks a resume request against the thread: there must be a pending approval, with one decision
 * per proposed action. Returns the index the resumed turn starts from, or an AppError.
 */
const checkResume = async (agent, req) =>
{
    const snapshot = await agent.getState(runConfig(req));
    const pending = pendingApprovalOf(snapshot);
    const language = contextOf(req).language;
    if (!pending) return new AppError(language === 'ar' ? 'مفيش طلب موافقة مستني رد' : 'Nothing is waiting for approval', 409);
    if (pending.actions.length !== req.body.decisions.length)
        return new AppError(`Expected ${pending.actions.length} decision(s), one per proposed action`, 400);
    return (snapshot.values?.messages ?? []).length;
};

// POST /agent/chat { threadId, message, language }
// POST /agent/chat/resume { threadId, decisions: [{ type: 'approve' | 'reject', message? }], language }
export const chat = asyncHandler(async (req, res, next) =>
{
    let snapshot;
    let from;
    const startedAt = Date.now();
    try
    {
        const agent = await getAgent();
        if (req.body.decisions)
        {
            from = await checkResume(agent, req);
            if (from instanceof AppError) return next(from);
        }
        await agent.invoke(inputOf(req), runConfig(req));
        snapshot = await agent.getState(runConfig(req));
    }
    catch (error)
    {
        return unavailable(error, req, next);
    }
    const result = turnResult(req, snapshot, from);
    logTurn(req, snapshot, from, startedAt, result.pendingApproval ? 'approval' : 'reply');
    res.status(200).json(result);
});

const HEARTBEAT_MS = 15_000;
// The graph node of LangChain createAgent that calls the model (middleware nodes are named after their hooks).
const MODEL_NODE = 'model_request';
const TOOLS_NODE = 'tools';

/** The messages a graph node just added, whatever shape its update has (object, Command list). */
const messagesIn = (update) =>
    (Array.isArray(update) ? update : [update]).flatMap((u) => u?.messages ?? u?.update?.messages ?? []);

/**
 * POST /agent/chat/stream { threadId, message, language }: the same turn as /chat, as Server-Sent
 * Events while it happens:
 *   token       { text }                      reply text as the model writes it
 *   tool        { name }                      the agent started a tool ("searching listings…")
 *   attachment  { ...artifact }               a tool's cards (listings, prices, the draft, an action's result)
 *   approval    { actions: [{ name, args }] } the agent proposes an action and waits: resume with
 *                                             /agent/chat/resume/stream and the user's decisions
 *   done        { ...same body as /chat }     the final reply; replaces the streamed text
 *   error       { status, message }
 * Closing the connection stops the run, so an abandoned answer costs no more model calls.
 * The resume endpoint streams the same events for the rest of a turn that waited for approval.
 */
export const chatStream = asyncHandler(async (req, res, next) =>
{
    let agent;
    let from;
    try
    {
        agent = await getAgent();
        if (req.body.decisions)
        {
            from = await checkResume(agent, req);
            if (from instanceof AppError) return next(from);
        }
    }
    catch (error)
    {
        const { status, message } = failureOf(error, contextOf(req).language);
        return res.status(status).json({ success: false, message });
    }

    res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        // no-transform keeps the compression middleware from buffering the stream
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const send = (event, data) =>
    {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => !res.writableEnded && res.write(': keep-alive\n\n'), HEARTBEAT_MS);
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });

    const config = runConfig(req);
    const sentArtifacts = new Set();
    const startedAt = Date.now();
    try
    {
        const stream = await agent.stream(inputOf(req), { ...config, streamMode: ['messages', 'updates'], signal: abort.signal });
        for await (const [mode, chunk] of stream)
        {
            if (mode === 'messages')
            {
                const [message, metadata] = chunk;
                const text = metadata?.langgraph_node === MODEL_NODE && typeOf(message) !== 'tool' ? textOf(message) : '';
                if (text) send('token', { text });
                continue;
            }
            for (const [node, update] of Object.entries(chunk))
            {
                // Middleware nodes re-emit the message list in their updates: read tool calls from
                // the model node and results from the tools node only, each once.
                for (const message of messagesIn(update))
                {
                    if (node === MODEL_NODE) for (const call of message.tool_calls ?? []) send('tool', { name: call.name });
                    if (node === TOOLS_NODE && typeOf(message) === 'tool' && message.artifact && !sentArtifacts.has(message.tool_call_id))
                    {
                        sentArtifacts.add(message.tool_call_id);
                        send('attachment', message.artifact);
                    }
                }
            }
        }
        const snapshot = await agent.getState(config);
        const result = turnResult(req, snapshot, from);
        if (result.pendingApproval) send('approval', result.pendingApproval);
        send('done', result);
        logTurn(req, snapshot, from, startedAt, result.pendingApproval ? 'approval' : 'reply');
    }
    catch (error)
    {
        if (!abort.signal.aborted) send('error', failureOf(error, contextOf(req).language));
    }
    finally
    {
        clearInterval(heartbeat);
        res.end();
    }
});

// GET /agent/threads/:threadId: the conversation so far, to show it again after the app restarts.
export const history = asyncHandler(async (req, res, next) =>
{
    let state;
    try
    {
        const agent = await getAgent();
        state = await agent.getState({ configurable: { thread_id: threadKey(req) } });
    }
    catch (error)
    {
        return unavailable(error, req, next);
    }
    const messages = (state?.values?.messages ?? [])
        .map((m) => ({ role: typeOf(m) === 'human' ? 'user' : typeOf(m) === 'ai' ? 'assistant' : null, text: textOf(m).trim() }))
        .filter((m) => m.role && m.text);
    res.status(200).json({
        success: true,
        threadId: req.params.threadId,
        messages,
        listingDraft: state?.values?.listingDraft ?? {},
        pendingApproval: pendingApprovalOf(state),
    });
});
