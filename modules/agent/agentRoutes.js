import { Router } from 'express';
import joi from 'joi';
import { optionalAuth } from '../../middelWares/authMiddleware.js';
import { AppError } from '../../middelWares/errorMiddleware.js';
import { validation } from '../../middelWares/validation.js';
import * as agent from './agentController.js';

const router = Router();

const threadId = joi.string().pattern(/^[A-Za-z0-9_-]{8,64}$/);

// Each message costs model calls: 30 messages per user (or address, for guests) per 10 minutes.
// In memory, per instance: it stops a runaway loop, not a determined attacker.
const LIMIT = 30;
const WINDOW_MS = 10 * 60 * 1000;
const counts = new Map();
export const resetAgentRateLimit = () => counts.clear();
const rateLimit = (req, res, next) =>
{
    const now = Date.now();
    const id = req.user?._id ? `u:${req.user._id}` : `ip:${req.ip}`;
    const entry = counts.get(id);
    if (!entry || now - entry.start >= WINDOW_MS)
    {
        counts.set(id, { start: now, count: 1 });
        if (counts.size > 10_000) for (const [key, value] of counts) if (now - value.start >= WINDOW_MS) counts.delete(key);
        return next();
    }
    if (entry.count >= LIMIT)
    {
        res.set('Retry-After', String(Math.ceil((entry.start + WINDOW_MS - now) / 1000)));
        return next(new AppError('Too many messages. Try again in a few minutes', 429));
    }
    entry.count += 1;
    return next();
};

const resumeBody = validation({
    body: joi.object({
        threadId: threadId.required(),
        decisions: joi.array().min(1).max(5).items(joi.object({
            type: joi.string().valid('approve', 'reject').required(),
            message: joi.string().trim().max(300),
        })).required(),
        language: joi.string().valid('ar', 'en'),
    }),
});

const chatBody = validation({
    body: joi.object({
        threadId: threadId.required(),
        message: joi.string().trim().min(1).max(1000).required(),
        language: joi.string().valid('ar', 'en'),
    }),
});

router.post('/chat', optionalAuth, rateLimit, chatBody, agent.chat);
router.post('/chat/stream', optionalAuth, rateLimit, chatBody, agent.chatStream);
// Continue a turn that waits for the user's approval of an action (send_inquiry, save_search)
router.post('/chat/resume', optionalAuth, rateLimit, resumeBody, agent.chat);
router.post('/chat/resume/stream', optionalAuth, rateLimit, resumeBody, agent.chatStream);

router.get('/threads/:threadId', optionalAuth, validation({ params: joi.object({ threadId: threadId.required() }) }), agent.history);

export default router;
