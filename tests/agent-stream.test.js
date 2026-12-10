import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { getApp, API } from './helpers/app.js';
import { makeUser, makeProperty, tokenFor, auth } from './helpers/factories.js';
import { toolCall, reply, lastToolText } from './helpers/scriptedModel.js';
import { newThread, parseSSE, setupAgentCheckpointer, useScript } from './helpers/agent.js';
import { setAgentForTests } from '../modules/agent/runtime.js';
import { resetAgentRateLimit } from '../modules/agent/agentRoutes.js';

// POST /agent/chat/stream: the same turn as /chat, delivered as Server-Sent Events.

let app;

const stream = (body, token) =>
{
    const req = request(app).post(`${API}/agent/chat/stream`).set('Accept-Encoding', 'gzip');
    if (token) req.set(auth(token));
    return req.send({ language: 'en', ...body });
};

const eventsOf = (res) => parseSSE(res.text);
const ofType = (events, type) => events.filter((e) => e.event === type).map((e) => e.data);

beforeAll(async () =>
{
    app = await getApp();
    await setupAgentCheckpointer();
});

beforeEach(() => resetAgentRateLimit());

afterAll(() => setAgentForTests(null));

describe('POST /agent/chat/stream', () =>
{
    it('streams tool activity, cards and the reply word by word, then the final result', async () =>
    {
        const owner = await makeUser();
        const listing = await makeProperty(owner, { title: 'Garden flat', category: 'rent', price: 5000 });
        useScript([
            toolCall('search_listings', { category: 'rent' }),
            () => reply('I found one flat for rent.'),
        ], { stream: true });

        const res = await stream({ threadId: newThread(), message: 'flats for rent?' }).expect(200);

        expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
        expect(res.headers['content-encoding']).toBeUndefined();
        const events = eventsOf(res);
        expect(events.map((e) => e.event).filter((e, i, all) => e !== all[i - 1]))
            .toEqual(['tool', 'attachment', 'token', 'done']);
        expect(ofType(events, 'tool')).toEqual([{ name: 'search_listings' }]);
        expect(ofType(events, 'attachment')[0].items.map((p) => p._id)).toEqual([String(listing._id)]);

        const tokens = ofType(events, 'token').map((t) => t.text);
        expect(tokens.length).toBeGreaterThan(1);
        const [done] = ofType(events, 'done');
        expect(tokens.join('')).toBe(done.reply);
        expect(done).toMatchObject({ success: true, reply: 'I found one flat for rent.', listingDraft: {} });
        expect(done.attachments).toHaveLength(1);
    });

    it('sends the same final result as /chat for a non-streaming model', async () =>
    {
        useScript([toolCall('search_help', { question: 'How many photos can I upload?' }), (messages) => reply(lastToolText(messages))]);
        const res = await stream({ threadId: newThread(), message: 'photos?' }).expect(200);
        const [done] = ofType(eventsOf(res), 'done');
        expect(done.reply).toMatch(/Up to 8 photos/);
        expect(ofType(eventsOf(res), 'token').map((t) => t.text).join('')).toBe(done.reply);
    });

    it('saves the streamed turn in the thread', async () =>
    {
        const user = await makeUser();
        const threadId = newThread();
        useScript([reply('Hello there.')], { stream: true });
        await stream({ threadId, message: 'Hi' }, tokenFor(user)).expect(200);

        const history = await request(app).get(`${API}/agent/threads/${threadId}`).set(auth(tokenFor(user))).expect(200);
        expect(history.body.messages).toEqual([{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello there.' }]);
    });

    it('sends an error event when a card number is blocked', async () =>
    {
        const model = useScript([reply('never')], { stream: true });
        const res = await stream({ threadId: newThread(), message: 'card 4111 1111 1111 1111' }).expect(200);
        expect(eventsOf(res)).toEqual([{ event: 'error', data: { status: 400, message: 'Please don\'t share card numbers in the chat' } }]);
        expect(model.calls).toHaveLength(0);
    });

    it('apologises in the user\'s language when the call limit ends the turn', async () =>
    {
        useScript(Array.from({ length: 20 }, () => toolCall('search_help', { question: 'again' })), { stream: true });
        const res = await stream({ threadId: newThread(), message: 'loop', language: 'ar' }).expect(200);
        const [done] = ofType(eventsOf(res), 'done');
        expect(done.reply).toMatch(/^معلش/);
        expect(ofType(eventsOf(res), 'tool')).toHaveLength(8);
    });

    it('ends with a short error in the user\'s language when the model keeps failing, never the raw error', async () =>
    {
        useScript([], { stream: true }); // every model call throws
        const res = await stream({ threadId: newThread(), message: 'سكن قريب من الجامعة', language: 'ar' }).expect(200);
        const events = eventsOf(res);
        expect(ofType(events, 'token')).toHaveLength(0);
        const [error] = ofType(events, 'error');
        expect(error.message).toMatch(/المساعد/);
        expect(res.text).not.toMatch(/Scripted model|Error/);
    }, 15000);

    it('answers with the fallback model when the main one keeps failing', async () =>
    {
        useScript([], { stream: true, fallback: [reply('Answered by the lighter model.')] }); // the main model always throws
        const res = await stream({ threadId: newThread(), message: 'hello' }).expect(200);
        const events = eventsOf(res);
        expect(ofType(events, 'error')).toHaveLength(0);
        const [done] = ofType(events, 'done');
        expect(done.reply).toBe('Answered by the lighter model.');
    }, 15000);

    it('answers 503 as JSON, before any stream starts, when no model is configured', async () =>
    {
        setAgentForTests(null);
        const res = await stream({ threadId: newThread(), message: 'hello' }).expect(503);
        expect(res.headers['content-type']).toMatch(/json/);
        expect(res.body.message).toMatch(/not available/);
    });

    it('validates and rate-limits like /chat', async () =>
    {
        await stream({ threadId: 'x', message: 'hi' }).expect(400);
        useScript(Array.from({ length: 40 }, () => reply('ok')));
        // the invalid request above already counted: rate limiting runs before validation
        for (let i = 0; i < 29; i += 1) await stream({ threadId: newThread(), message: 'hi' }).expect(200);
        await stream({ threadId: newThread(), message: 'hi' }).expect(429);
    });
});
