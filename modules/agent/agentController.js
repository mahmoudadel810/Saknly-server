import { PIIDetectionError } from 'langchain';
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

const textOf = (message) =>
    typeof message.content === 'string'
        ? message.content
        : (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('');

const typeOf = (message) => message._getType?.() ?? message.type;

const unavailable = (error, next) =>
{
    if (error instanceof PIIDetectionError)
        return next(new AppError('Please don\'t share card numbers in the chat', 400));
    logger.warn(`Agent failed: ${error.message}`);
    return next(new AppError(error instanceof AgentUnavailableError
        ? 'The assistant is not available right now'
        : 'The assistant could not answer right now. Try again in a moment', 503));
};

// The call-limit middleware ends a runaway turn with its own English diagnostic as the last AI
// message; the user gets a short apology in their language instead.
const STOPPED_BY_LIMIT = /^(Model|Tool) call limits? exceeded/i;
const limitReply = {
    ar: 'معلش، ماقدرتش أوصل لإجابة المرة دي. ممكن توضح طلبك أكتر أو تجرب بحث أبسط؟',
    en: "Sorry, I couldn't get to an answer this time. Could you rephrase or try a simpler search?",
};

// POST /agent/chat { threadId, message, language }
export const chat = asyncHandler(async (req, res, next) =>
{
    let result;
    try
    {
        const agent = await getAgent();
        // recursionLimit counts graph steps, and every middleware hook is a step: it is only a
        // backstop, set high enough that the model/tool call limits in agent.js stop a turn first.
        result = await agent.invoke(
            { messages: [{ role: 'user', content: req.body.message }] },
            { configurable: { thread_id: threadKey(req) }, context: contextOf(req), recursionLimit: 100 },
        );
    }
    catch (error)
    {
        return unavailable(error, next);
    }

    // This turn's messages: everything after the user's message just sent.
    const messages = result.messages ?? [];
    let start = messages.length - 1;
    while (start >= 0 && typeOf(messages[start]) !== 'human') start -= 1;
    const turn = messages.slice(start + 1);
    const attachments = turn.filter((m) => typeOf(m) === 'tool' && m.artifact).map((m) => m.artifact);
    const lastText = [...turn].reverse().map((m) => (typeOf(m) === 'ai' ? textOf(m).trim() : '')).find(Boolean) ?? '';
    const reply = STOPPED_BY_LIMIT.test(lastText) ? limitReply[contextOf(req).language] : lastText;

    res.status(200).json({ success: true, threadId: req.body.threadId, reply, attachments, listingDraft: result.listingDraft ?? {} });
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
        return unavailable(error, next);
    }
    const messages = (state?.values?.messages ?? [])
        .map((m) => ({ role: typeOf(m) === 'human' ? 'user' : typeOf(m) === 'ai' ? 'assistant' : null, text: textOf(m).trim() }))
        .filter((m) => m.role && m.text);
    res.status(200).json({ success: true, threadId: req.params.threadId, messages, listingDraft: state?.values?.listingDraft ?? {} });
});
