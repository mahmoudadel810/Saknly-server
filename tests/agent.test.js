import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import { getApp, API } from './helpers/app.js';
import { makeUser, makeProperty, makePendingProperty, tokenFor, auth } from './helpers/factories.js';
import { scriptedModel, toolCall, reply, lastToolText, textOf } from './helpers/scriptedModel.js';
import { buildSaknlyAgent } from '../modules/agent/agent.js';
import { createRetriever } from '../modules/agent/retriever.js';
import { setAgentForTests } from '../modules/agent/runtime.js';
import { resetAgentRateLimit } from '../modules/agent/agentRoutes.js';

// The agent end to end over HTTP: real tools against the in-memory MongoDB, the real MongoDB
// checkpointer for memory, and a scripted model in place of Gemini.

let app;
let checkpointer;
let threadSeq = 0;
const newThread = () => `thread-${Date.now()}-${(threadSeq += 1)}`;

const useScript = (script) =>
{
    const model = scriptedModel(script);
    setAgentForTests(buildSaknlyAgent({ model, checkpointer, retriever: createRetriever(), summarize: false }));
    return model;
};

const chat = (body, token) =>
{
    const req = request(app).post(`${API}/agent/chat`);
    if (token) req.set(auth(token));
    return req.send({ language: 'en', ...body });
};

beforeAll(async () =>
{
    app = await getApp();
    checkpointer = new MongoDBSaver({
        client: mongoose.connection.getClient(),
        dbName: mongoose.connection.db.databaseName,
        checkpointCollectionName: 'agent_checkpoints',
        checkpointWritesCollectionName: 'agent_checkpoint_writes',
    });
    await checkpointer.setup?.();
});

beforeEach(() => resetAgentRateLimit());

afterAll(() => setAgentForTests(null));

describe('POST /agent/chat', () =>
{
    it('answers from search_listings and returns only published listings as cards', async () =>
    {
        const owner = await makeUser();
        const published = await makeProperty(owner, { title: 'Sunny flat in Tanta', category: 'rent', price: 4000 });
        await makePendingProperty(owner, { title: 'Pending flat', category: 'rent', price: 3500 });
        await makeProperty(owner, { title: 'Flat for sale', category: 'sale', price: 900000 });

        const model = useScript([
            toolCall('search_listings', { category: 'rent', limit: 5 }),
            (messages) => reply(`Here is what I found. ${lastToolText(messages).split('\n')[0]}`),
        ]);

        const res = await chat({ threadId: newThread(), message: 'Any flats for rent?' }).expect(200);

        expect(res.body.reply).toMatch(/^Here is what I found\. 1 published listings match/);
        expect(res.body.attachments).toHaveLength(1);
        expect(res.body.attachments[0].type).toBe('listings');
        expect(res.body.attachments[0].items.map((p) => p._id)).toEqual([String(published._id)]);
        expect(model.calls).toHaveLength(2);
    });

    it('remembers earlier turns of the same thread', async () =>
    {
        const threadId = newThread();
        useScript([reply('Nice to meet you, Mona.')]);
        await chat({ threadId, message: 'My name is Mona' }).expect(200);

        const model = useScript([(messages) => reply(`You said: ${messages.filter((m) => m._getType() === 'human').map(textOf).join(' / ')}`)]);
        const res = await chat({ threadId, message: 'What is my name?' }).expect(200);

        expect(res.body.reply).toBe('You said: My name is Mona / What is my name?');
        expect(model.calls[0].some((m) => textOf(m) === 'Nice to meet you, Mona.')).toBe(true);
    });

    it('keeps each user\'s threads private even when the thread id is reused', async () =>
    {
        const threadId = newThread();
        const alice = await makeUser();
        const bob = await makeUser();

        useScript([reply('Your budget is noted: 5000 EGP.')]);
        await chat({ threadId, message: 'My budget is 5000 EGP' }, tokenFor(alice)).expect(200);

        const bobView = await request(app).get(`${API}/agent/threads/${threadId}`).set(auth(tokenFor(bob))).expect(200);
        const guestView = await request(app).get(`${API}/agent/threads/${threadId}`).expect(200);
        const aliceView = await request(app).get(`${API}/agent/threads/${threadId}`).set(auth(tokenFor(alice))).expect(200);

        expect(bobView.body.messages).toEqual([]);
        expect(guestView.body.messages).toEqual([]);
        expect(aliceView.body.messages).toEqual([
            { role: 'user', text: 'My budget is 5000 EGP' },
            { role: 'assistant', text: 'Your budget is noted: 5000 EGP.' },
        ]);
    });

    it('lists only the signed-in user\'s own listings, and asks guests to sign in', async () =>
    {
        const me = await makeUser();
        const other = await makeUser();
        const mine = await makePendingProperty(me, { title: 'My pending flat' });
        await makeProperty(other, { title: 'Someone else\'s flat' });

        useScript([toolCall('my_listings'), (messages) => reply(lastToolText(messages))]);
        const signedIn = await chat({ threadId: newThread(), message: 'Show my listings' }, tokenFor(me)).expect(200);
        expect(signedIn.body.attachments[0].items.map((p) => p._id)).toEqual([String(mine._id)]);
        expect(signedIn.body.reply).toMatch(/My pending flat .*under review/);

        useScript([toolCall('my_listings'), (messages) => reply(lastToolText(messages))]);
        const guest = await chat({ threadId: newThread(), message: 'Show my listings' }).expect(200);
        expect(guest.body.attachments).toEqual([]);
        expect(guest.body.reply).toMatch(/not signed in/);
    });

    it('computes market prices from published listings only', async () =>
    {
        const owner = await makeUser();
        for (const price of [2000, 3000, 4000, 10000]) await makeProperty(owner, { category: 'rent', price });
        await makePendingProperty(owner, { category: 'rent', price: 99000 });

        useScript([toolCall('market_prices', { category: 'rent' }), (messages) => reply(lastToolText(messages))]);
        const res = await chat({ threadId: newThread(), message: 'What do flats rent for?' }).expect(200);

        expect(res.body.attachments[0]).toMatchObject({ type: 'prices', count: 4, min: 2000, median: 3500, max: 10000 });
    });

    it('builds a listing draft across turns and reports what is still missing', async () =>
    {
        const threadId = newThread();
        useScript([
            toolCall('update_listing_draft', { category: 'rent', price: 4500, area: 110 }),
            (messages) => reply(lastToolText(messages)),
        ]);
        const first = await chat({ threadId, message: 'I want to rent out my flat for 4500, 110 m2' }).expect(200);
        expect(first.body.listingDraft).toMatchObject({ category: 'rent', price: 4500, area: 110 });
        expect(first.body.reply).toMatch(/Still needed: .*bathrooms/);

        useScript([toolCall('update_listing_draft', { bathrooms: 1 }), toolCall('show_listing_draft'), reply('Here is your draft.')]);
        const second = await chat({ threadId, message: 'It has one bathroom' }).expect(200);
        expect(second.body.listingDraft).toMatchObject({ category: 'rent', price: 4500, area: 110, bathrooms: 1 });
        const card = second.body.attachments.find((a) => a.type === 'listing_draft');
        expect(card.missing).not.toContain('bathrooms');
        expect(card.missing).toContain('title');
    });

    it('answers help questions from the knowledge base', async () =>
    {
        useScript([toolCall('search_help', { question: 'How many photos can I upload?' }), (messages) => reply(lastToolText(messages))]);
        const res = await chat({ threadId: newThread(), message: 'How many photos can I upload?' }).expect(200);
        expect(res.body.reply).toMatch(/Up to 8 photos/);
    });

    it('rejects a card number before it reaches the model', async () =>
    {
        const model = useScript([reply('should not be called')]);
        const res = await chat({ threadId: newThread(), message: 'my card is 4111 1111 1111 1111' }).expect(400);
        expect(res.body.message).toMatch(/card numbers/);
        expect(model.calls).toHaveLength(0);
    });

    it('stops a model that keeps calling tools and apologises in the user\'s language', async () =>
    {
        const looping = () => Array.from({ length: 20 }, () => toolCall('search_help', { question: 'again' }));

        const model = useScript(looping());
        const en = await chat({ threadId: newThread(), message: 'loop forever' }).expect(200);
        expect(model.calls).toHaveLength(8);
        expect(en.body.reply).toMatch(/^Sorry, I couldn't get to an answer/);

        useScript(looping());
        const ar = await chat({ threadId: newThread(), message: 'loop forever', language: 'ar' }).expect(200);
        expect(ar.body.reply).toMatch(/^معلش/);
    });

    it('validates the request', async () =>
    {
        await chat({ threadId: 'x', message: 'hi' }).expect(400);
        await chat({ threadId: newThread(), message: '' }).expect(400);
        await chat({ threadId: newThread(), message: 'a'.repeat(1001) }).expect(400);
    });

    it('reports 503 when no model is configured', async () =>
    {
        setAgentForTests(null);
        const res = await chat({ threadId: newThread(), message: 'hello' }).expect(503);
        expect(res.body.message).toMatch(/not available/);
    });
});
