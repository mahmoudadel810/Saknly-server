import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { getApp, API } from './helpers/app.js';
import { makeUser, makeAdmin, makeProperty, makePendingProperty, tokenFor, auth } from './helpers/factories.js';
import { toolCall, reply, lastToolText } from './helpers/scriptedModel.js';
import { newThread, setupAgentCheckpointer, useScript } from './helpers/agent.js';
import ListingEmbedding from '../Model/ListingEmbeddingModel.js';
import { setEmbedderForTests } from '../services/ai/embeddings.js';
import { indexListing, listingText, semanticSearch } from '../services/ai/listingIndex.js';
import { handleAiJob } from '../workers/aiWorker.js';
import { PermanentJobError } from '../services/queue/consumer.js';
import { setAgentForTests } from '../modules/agent/runtime.js';
import { resetAgentRateLimit } from '../modules/agent/agentRoutes.js';

// Semantic search over listings: indexing follows a listing's life (publish, edit, deny, delete),
// hybrid search ranks by meaning inside structured filters, and the agent's search tool uses it.
// A deterministic bag-of-words embedder stands in for Gemini: texts sharing words are close.

const DIMS = 256;
const words = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
const embed = (text) =>
{
    const v = new Array(DIMS).fill(0);
    for (const w of words(text)) v[[...w].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7) % DIMS] += 1;
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
};
const fakeEmbedder = () => ({
    model: 'fake-bow',
    embedDocuments: vi.fn(async (texts) => texts.map(embed)),
    embedQuery: vi.fn(async (text) => embed(text)),
});

let app;
let embedder;

beforeAll(async () =>
{
    app = await getApp();
    await setupAgentCheckpointer();
});

beforeEach(() =>
{
    embedder = fakeEmbedder();
    setEmbedderForTests(embedder);
    resetAgentRateLimit();
});

afterAll(() =>
{
    setEmbedderForTests(undefined);
    setAgentForTests(null);
});

const indexed = async (owner, overrides) =>
{
    const p = await makeProperty(owner, overrides);
    await indexListing(p._id);
    return p;
};

describe('listing index', () =>
{
    it('describes a listing with what people search for', async () =>
    {
        const owner = await makeUser();
        const p = await makeProperty(owner, {
            title: 'Flat near the university', category: 'student', price: 2500, amenities: ['شرفة'],
            description: 'Quiet street, five minutes walk',
        });
        const text = listingText(p.toObject());
        expect(text).toMatch(/Flat near the university/);
        expect(text).toMatch(/student housing/);
        expect(text).toMatch(/2500 EGP/);
        expect(text).toMatch(/Amenities: شرفة/);
        expect(text).toMatch(/Quiet street/);
    });

    it('indexes a listing when an admin approves it, and not while it waits for review', async () =>
    {
        const owner = await makeUser();
        const admin = await makeAdmin();
        const pending = await makePendingProperty(owner);
        expect(await ListingEmbedding.countDocuments()).toBe(0);

        await request(app).put(`${API}/properties/${pending._id}/approve`).set(auth(tokenFor(admin))).send({}).expect(200);

        const entry = await ListingEmbedding.findOne({ property: pending._id }).lean();
        expect(entry).toMatchObject({ model: 'fake-bow', category: 'rent', price: 3000 });
        expect(entry.vector).toHaveLength(DIMS);
    });

    it('drops a listing from the index when its owner edits it back into review, and when it is deleted', async () =>
    {
        const owner = await makeUser();
        const a = await indexed(owner);
        const b = await indexed(owner);

        await request(app).put(`${API}/properties/updateProperty/${a._id}`).set(auth(tokenFor(owner))).send({ title: 'Renamed flat' }).expect(200);
        expect(await ListingEmbedding.exists({ property: a._id })).toBeNull();

        await request(app).delete(`${API}/properties/deleteProperty/${b._id}`).set(auth(tokenFor(owner))).expect(200);
        expect(await ListingEmbedding.countDocuments()).toBe(0);
    });

    it('re-embeds only when the text changed', async () =>
    {
        const owner = await makeUser();
        const p = await indexed(owner, { title: 'Old title' });
        expect(embedder.embedDocuments).toHaveBeenCalledTimes(1);

        expect(await indexListing(p._id)).toEqual({ status: 'unchanged' });
        expect(embedder.embedDocuments).toHaveBeenCalledTimes(1);

        p.title = 'New title';
        await p.save();
        expect(await indexListing(p._id)).toEqual({ status: 'indexed' });
        expect(embedder.embedDocuments).toHaveBeenCalledTimes(2);
    });

    it('keeps the approval working when the embedding model fails', async () =>
    {
        embedder.embedDocuments.mockRejectedValueOnce(new Error('quota exceeded'));
        const owner = await makeUser();
        const admin = await makeAdmin();
        const pending = await makePendingProperty(owner);
        await request(app).put(`${API}/properties/${pending._id}/approve`).set(auth(tokenFor(admin))).send({}).expect(200);
        expect(await ListingEmbedding.countDocuments()).toBe(0);
    });

    it('stores nothing when the embedding model returns an empty vector', async () =>
    {
        embedder.embedDocuments.mockResolvedValueOnce([[]]);
        const owner = await makeUser();
        const p = await makeProperty(owner);
        await expect(indexListing(p._id)).rejects.toThrow('no vector');
        expect(await ListingEmbedding.countDocuments()).toBe(0);
    });

    it('is a no-op without an embedding model', async () =>
    {
        setEmbedderForTests(null);
        const owner = await makeUser();
        const p = await makeProperty(owner);
        expect(await indexListing(p._id)).toMatchObject({ status: 'skipped' });
        expect(await semanticSearch({ query: 'anything' })).toBeNull();
    });
});

describe('semantic search', () =>
{
    it('ranks by meaning inside the structured filters, and only returns public listings', async () =>
    {
        const owner = await makeUser();
        const best = await indexed(owner, { title: 'Quiet flat near Cairo University', description: 'Sunny balcony, quiet street', category: 'rent' });
        const other = await indexed(owner, { title: 'Busy downtown flat', description: 'Above a market', category: 'rent' });
        await indexed(owner, { title: 'Quiet villa near Cairo University with a balcony', category: 'sale', price: 5_000_000 });
        const hidden = await indexed(owner, { title: 'Quiet flat near Cairo University balcony', category: 'rent' });
        await hidden.updateOne({ isActive: false }); // unlisted after it was indexed

        const hits = await semanticSearch({ query: 'quiet flat with a balcony near Cairo University', filters: { category: 'rent' }, k: 5, fields: 'title' });

        expect(hits.map((h) => String(h.listing._id))).toEqual([String(best._id), String(other._id)]);
        expect(hits[0].score).toBeGreaterThan(hits[1].score);
    });

    it('applies price and bedroom filters before ranking', async () =>
    {
        const owner = await makeUser();
        await indexed(owner, { title: 'Garden flat', price: 9000, bedrooms: 3 });
        const fits = await indexed(owner, { title: 'Small garden flat', price: 4000, bedrooms: 3 });
        await indexed(owner, { title: 'Garden studio', price: 3000, bedrooms: 1 });

        const hits = await semanticSearch({ query: 'garden flat', filters: { maxPrice: 5000, minBedrooms: 2 }, fields: 'title' });
        expect(hits.map((h) => String(h.listing._id))).toEqual([String(fits._id)]);
    });

    it('lets the agent search by description and returns the ranked cards', async () =>
    {
        const owner = await makeUser();
        const best = await indexed(owner, { title: 'Flat with a sea view', description: 'Big balcony facing the sea', category: 'rent' });
        await indexed(owner, { title: 'Flat in a quiet compound', category: 'rent' });

        useScript([
            toolCall('search_listings', { category: 'rent', query: 'balcony with a view of the sea', limit: 2 }),
            (messages) => reply(lastToolText(messages)),
        ]);
        const res = await request(app).post(`${API}/agent/chat`).send({ threadId: newThread(), message: 'I want to see the sea', language: 'en' }).expect(200);

        const [cards] = res.body.attachments;
        expect(cards.ranking).toBe('semantic');
        expect(cards.items[0]._id).toBe(String(best._id));
        expect(res.body.reply).toMatch(/closest to "balcony with a view of the sea"/);
    });

    it('falls back to keyword search in the agent when no embedding model is configured', async () =>
    {
        setEmbedderForTests(null);
        const owner = await makeUser();
        const match = await makeProperty(owner, { title: 'Flat near the Nile corniche', category: 'rent' });
        await makeProperty(owner, { title: 'Flat in a compound', category: 'rent' });

        useScript([toolCall('search_listings', { query: 'corniche' }), (messages) => reply(lastToolText(messages))]);
        const res = await request(app).post(`${API}/agent/chat`).send({ threadId: newThread(), message: 'near the corniche?', language: 'en' }).expect(200);

        expect(res.body.attachments[0].items.map((p) => p._id)).toEqual([String(match._id)]);
        expect(res.body.attachments[0].ranking).toBeUndefined();
    });
});

describe('AI worker', () =>
{
    const context = { queue: 'ai.listings', messageId: 'm1', attempt: 1 };

    it('indexes a listing from a queued job', async () =>
    {
        const owner = await makeUser();
        const p = await makeProperty(owner);
        await handleAiJob({ type: 'listing.index', data: { propertyId: String(p._id) } }, context);
        expect(await ListingEmbedding.exists({ property: p._id })).not.toBeNull();
    });

    it('rejects malformed jobs permanently, so they are dead-lettered instead of retried', async () =>
    {
        await expect(handleAiJob({ type: 'listing.index', data: {} }, context)).rejects.toBeInstanceOf(PermanentJobError);
        await expect(handleAiJob({ type: 'listing.unknown', data: { propertyId: '0123456789abcdef01234567' } }, context)).rejects.toBeInstanceOf(PermanentJobError);
    });

    it('lets a model failure throw, so the job is retried', async () =>
    {
        embedder.embedDocuments.mockRejectedValueOnce(new Error('503 from the model'));
        const owner = await makeUser();
        const p = await makeProperty(owner);
        await expect(handleAiJob({ type: 'listing.index', data: { propertyId: String(p._id) } }, context)).rejects.toThrow('503');
    });
});
