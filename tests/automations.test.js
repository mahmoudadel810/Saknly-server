import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { getApp, API } from './helpers/app.js';
import { makeUser, makeAdmin, makeProperty, makePendingProperty, tokenFor, auth } from './helpers/factories.js';
import sendEmail from '../services/sendEmail.js';
import Property from '../Model/PropertyModel.js';
import SavedSearch from '../Model/SavedSearchModel.js';
import { setEmbedderForTests } from '../services/ai/embeddings.js';
import { setChatModelForTests } from '../services/ai/chatModel.js';
import { reviewListing } from '../services/ai/listingReview.js';
import { alertSavedSearches, createSavedSearch } from '../services/ai/savedSearchAlerts.js';
import { indexListing } from '../services/ai/listingIndex.js';
import { handleAiJob } from '../workers/aiWorker.js';

// The automations around a listing's life: AI pre-moderation when it enters review, and
// saved-search alerts when it is published. A bag-of-words embedder stands in for Gemini and a
// scripted structured-output model for the reviewing LLM.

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

/** A chat model whose structured output is `result` (or throws `result` when it is an Error). */
const reviewingModel = (result) =>
{
    const invoke = vi.fn(async () => { if (result instanceof Error) throw result; return result; });
    return { model: 'fake-reviewer', invoke, withStructuredOutput: vi.fn(() => ({ invoke })) };
};

const IMAGE = [{ publicId: 'saknly/x', url: 'https://x/x.jpg', isMain: true }];
const DESCRIPTION = 'شقة واسعة في دور ثالث، تشطيب سوبر لوكس، قريبة من المواصلات والخدمات.';

let app;
beforeAll(async () => { app = await getApp(); });
beforeEach(() =>
{
    setEmbedderForTests(fakeEmbedder());
    setChatModelForTests(null);
    sendEmail.mockClear();
});
afterAll(() =>
{
    setEmbedderForTests(undefined);
    setChatModelForTests(undefined);
});

const emailsTo = (address) => sendEmail.mock.calls.map(([options]) => options).filter((o) => o.to === address);

describe('AI pre-moderation of listings in review', () =>
{
    const comparables = async (owner, n = 6, price = 3000) =>
    {
        for (let i = 0; i < n; i += 1) await makeProperty(owner, { price: price + i * 100, location: { address: 'x', city: 'طنطا' } });
    };

    it('flags a suspiciously low price, contact details in the text and missing photos', async () =>
    {
        const owner = await makeUser();
        await comparables(owner);
        const p = await makePendingProperty(owner, { price: 300, description: `${DESCRIPTION} كلمني على ٠١٠١٢٣٤٥٦٧٨ واتساب` });

        expect(await reviewListing(p._id)).toEqual({ status: 'reviewed', verdict: 'check' });
        const { aiReview } = await Property.findById(p._id).select('+aiReview').lean();
        expect(aiReview.model).toBe('rules');
        expect(aiReview.issues.map((i) => i.code).sort()).toEqual(['contact_in_text', 'no_images', 'price_too_low']);
    });

    it('passes a normal listing, and does not review the same content twice', async () =>
    {
        const owner = await makeUser();
        await comparables(owner);
        const p = await makePendingProperty(owner, { price: 3200, description: DESCRIPTION, images: IMAGE });

        expect(await reviewListing(p._id)).toEqual({ status: 'reviewed', verdict: 'ok' });
        expect(await reviewListing(p._id)).toEqual({ status: 'unchanged' });
        await Property.updateOne({ _id: p._id }, { $set: { price: 32000 } });
        expect(await reviewListing(p._id)).toEqual({ status: 'reviewed', verdict: 'check' });
    });

    it("adds the model's findings, and its reject suggestion decides the verdict", async () =>
    {
        const model = reviewingModel({
            verdict: 'reject_suggested',
            summary: 'الإعلان يطلب عربون قبل المعاينة.',
            issues: [{ code: 'scam_signals', severity: 'check', message: 'يطلب تحويل عربون قبل المعاينة.' }],
        });
        setChatModelForTests(model);
        const p = await makePendingProperty(await makeUser(), { description: DESCRIPTION, images: IMAGE });

        expect(await reviewListing(p._id)).toEqual({ status: 'reviewed', verdict: 'reject_suggested' });
        const { aiReview } = await Property.findById(p._id).select('+aiReview').lean();
        expect(aiReview).toMatchObject({ model: 'fake-reviewer', summary: 'الإعلان يطلب عربون قبل المعاينة.' });
        expect(aiReview.issues.map((i) => i.code)).toContain('scam_signals');
        // The model saw the listing's fields, not the owner's contact details
        const sent = JSON.stringify(model.invoke.mock.calls[0][0]);
        expect(sent).toContain(DESCRIPTION);
        expect(sent).not.toContain('owner@example.test');
    });

    it('falls back to the rules when the model fails', async () =>
    {
        setChatModelForTests(reviewingModel(new Error('503 high demand')));
        const p = await makePendingProperty(await makeUser(), { description: DESCRIPTION, images: IMAGE });
        expect(await reviewListing(p._id)).toEqual({ status: 'reviewed', verdict: 'ok' });
        expect((await Property.findById(p._id).select('+aiReview').lean()).aiReview.model).toBe('rules (model failed)');
    });

    it('skips listings that are not waiting for review', async () =>
    {
        const p = await makeProperty(await makeUser());
        expect(await reviewListing(p._id)).toEqual({ status: 'skipped', reason: 'not pending' });
    });

    it('runs from the AI queue, and admins see the review while the public never does', async () =>
    {
        const owner = await makeUser();
        const p = await makePendingProperty(owner, { price: 1, description: DESCRIPTION, images: IMAGE });
        await handleAiJob({ type: 'listing.review', data: { propertyId: String(p._id) } }, { queue: 'ai.listings' });

        const pending = await request(app).get(`${API}/properties/pending`).set(auth(tokenFor(await makeAdmin()))).expect(200);
        expect(pending.body.data.find((x) => x._id === String(p._id)).aiReview.verdict).toBe('ok');

        await Property.updateOne({ _id: p._id }, { $set: { status: 'available', isApproved: true, isActive: true } });
        const publicView = await request(app).get(`${API}/properties/${p._id}`);
        expect(JSON.stringify(publicView.body)).not.toContain('aiReview');
        // An owner cannot write the review into their own listing
        await request(app).put(`${API}/properties/${p._id}`).set(auth(tokenFor(owner)))
            .send({ aiReview: { verdict: 'ok', summary: 'fine' } });
        expect((await Property.findById(p._id).select('+aiReview').lean()).aiReview.summary).not.toBe('fine');
    });
});

describe('saved-search alerts', () =>
{
    const publish = async (owner, overrides) =>
    {
        const p = await makeProperty(owner, overrides);
        await indexListing(p._id);
        return alertSavedSearches(p._id);
    };

    it('emails once per listing to searches whose filters it meets, never to its own owner', async () =>
    {
        const [seeker, other, owner] = await Promise.all([makeUser(), makeUser(), makeUser()]);
        await createSavedSearch(seeker._id, { name: 'إيجار طنطا', filters: { category: 'rent', city: 'طنطا', maxPrice: 5000 } });
        await createSavedSearch(other._id, { name: 'بيع', filters: { category: 'sale' } });
        await createSavedSearch(owner._id, { name: 'كل الإيجار', filters: { category: 'rent' } });

        const p = await makeProperty(owner, { title: 'شقة للإيجار في طنطا', price: 4000 });
        await indexListing(p._id);
        expect(await alertSavedSearches(p._id)).toEqual({ status: 'matched', sent: 1 });
        const [email] = emailsTo(seeker.email);
        expect(email.subject).toContain('إيجار طنطا');
        expect(email.message).toContain(`/properties/${p._id}`);
        expect(emailsTo(other.email)).toHaveLength(0);
        expect(emailsTo(owner.email)).toHaveLength(0);

        // A repeated job sends nothing again
        expect(await alertSavedSearches(p._id)).toEqual({ status: 'none', sent: 0 });
        expect(emailsTo(seeker.email)).toHaveLength(1);
    });

    it('matches a described search by meaning', async () =>
    {
        const [seeker, owner] = await Promise.all([makeUser(), makeUser()]);
        await createSavedSearch(seeker._id, { query: 'student room near the university campus', filters: { category: 'student' } });
        const studentDetails = { isEnabled: true, roomType: 'private', maxStudents: 1 };

        expect((await publish(owner, { category: 'student', title: 'Garden flat', description: 'Garden flat with parking for families', studentHousingDetails: studentDetails })).sent).toBe(0);
        expect((await publish(owner, { category: 'student', title: 'Student room near the university', description: 'Furnished student room, five minutes walk to the university campus', studentHousingDetails: studentDetails })).sent).toBe(1);
    });

    it('does not alert about a listing that is not public', async () =>
    {
        const seeker = await makeUser();
        await createSavedSearch(seeker._id, { filters: { category: 'rent' } });
        const p = await makePendingProperty(await makeUser());
        expect(await alertSavedSearches(p._id)).toEqual({ status: 'skipped', sent: 0 });
    });

    it('sends the alert when an admin approves a matching listing', async () =>
    {
        const seeker = await makeUser();
        await createSavedSearch(seeker._id, { name: 'طنطا', filters: { city: 'طنطا' } });
        const p = await makePendingProperty(await makeUser());
        await request(app).put(`${API}/properties/${p._id}/approve`).set(auth(tokenFor(await makeAdmin()))).expect(200);
        await vi.waitFor(() => expect(emailsTo(seeker.email).some((e) => e.subject.includes('طنطا'))).toBe(true));
    });

    it('lets a signed-in user list, pause and delete their own saved searches only', async () =>
    {
        const [me, someone] = await Promise.all([makeUser(), makeUser()]);
        await request(app).post(`${API}/saved-searches`).send({ filters: { category: 'rent' } }).expect(401);
        await request(app).post(`${API}/saved-searches`).set(auth(tokenFor(me))).send({ filters: {} }).expect(400);
        await request(app).post(`${API}/saved-searches`).set(auth(tokenFor(me))).send({ filters: { category: 'villa' } }).expect(400);

        const created = await request(app).post(`${API}/saved-searches`).set(auth(tokenFor(me)))
            .send({ name: 'شقق طنطا', query: 'هادية وقريبة من الجامعة', filters: { city: 'طنطا', maxPrice: 6000 } }).expect(201);
        const id = created.body.data._id;
        expect(created.body.data.queryVector).toBeUndefined();

        const mine = await request(app).get(`${API}/saved-searches`).set(auth(tokenFor(me))).expect(200);
        expect(mine.body.data.map((s) => s.name)).toEqual(['شقق طنطا']);
        expect(mine.body.data[0].queryVector).toBeUndefined();

        await request(app).patch(`${API}/saved-searches/${id}`).set(auth(tokenFor(someone))).send({ active: false }).expect(404);
        await request(app).delete(`${API}/saved-searches/${id}`).set(auth(tokenFor(someone))).expect(404);
        const paused = await request(app).patch(`${API}/saved-searches/${id}`).set(auth(tokenFor(me))).send({ active: false }).expect(200);
        expect(paused.body.data.active).toBe(false);
        await request(app).delete(`${API}/saved-searches/${id}`).set(auth(tokenFor(me))).expect(200);
        expect(await SavedSearch.countDocuments({ user: me._id })).toBe(0);
    });

    it('caps the number of saved searches per user', async () =>
    {
        const me = await makeUser();
        for (let i = 0; i < 10; i += 1) await createSavedSearch(me._id, { filters: { maxPrice: 1000 + i } });
        await request(app).post(`${API}/saved-searches`).set(auth(tokenFor(me))).send({ filters: { category: 'rent' } }).expect(409);
    });
});
