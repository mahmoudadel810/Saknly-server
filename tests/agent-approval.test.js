import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { getApp, API } from './helpers/app.js';
import { makeUser, makeProperty, tokenFor, auth } from './helpers/factories.js';
import { toolCall, reply, lastToolText } from './helpers/scriptedModel.js';
import { newThread, parseSSE, setupAgentCheckpointer, useScript } from './helpers/agent.js';
import sendEmail from '../services/sendEmail.js';
import PropertyInquiry from '../Model/PropertyInquiryModel.js';
import SavedSearch from '../Model/SavedSearchModel.js';
import { setAgentForTests } from '../modules/agent/runtime.js';
import { resetAgentRateLimit } from '../modules/agent/agentRoutes.js';

// Human in the loop: actions with an effect outside the chat (contacting an owner, saving a search
// alert) pause the turn until the user approves or declines; nothing happens before that.

let app;
beforeAll(async () =>
{
    app = await getApp();
    await setupAgentCheckpointer();
});
beforeEach(() =>
{
    resetAgentRateLimit();
    sendEmail.mockClear();
});
afterAll(() => setAgentForTests(null));

const chat = (token, body) => request(app).post(`${API}/agent/chat`).set(auth(token)).send({ language: 'en', ...body });
const resume = (token, body) => request(app).post(`${API}/agent/chat/resume`).set(auth(token)).send({ language: 'en', ...body });
const MESSAGE = 'Hello, is the flat still available? I would like to view it this week.';

const setup = async () =>
{
    const [owner, user] = await Promise.all([makeUser(), makeUser({ phone: '01011112222' })]);
    const listing = await makeProperty(owner, { title: 'Garden flat' });
    return { owner, user, listing, token: tokenFor(user) };
};

describe('actions that wait for approval', () =>
{
    it('sends the inquiry only after the user approves it', async () =>
    {
        const { owner, user, listing, token } = await setup();
        useScript([
            toolCall('send_inquiry', { propertyId: String(listing._id), message: MESSAGE }),
            (messages) => reply(`Done: ${lastToolText(messages)}`),
        ]);
        const threadId = newThread();

        const asked = await chat(token, { threadId, message: 'contact the owner of the garden flat' }).expect(200);
        expect(asked.body.pendingApproval).toEqual({ actions: [{ name: 'send_inquiry', args: { propertyId: String(listing._id), message: MESSAGE } }] });
        expect(await PropertyInquiry.countDocuments()).toBe(0);
        expect(sendEmail).not.toHaveBeenCalled();

        // Reopening the chat shows the same pending approval
        const history = await request(app).get(`${API}/agent/threads/${threadId}`).set(auth(token)).expect(200);
        expect(history.body.pendingApproval.actions[0].name).toBe('send_inquiry');

        const done = await resume(token, { threadId, decisions: [{ type: 'approve' }] }).expect(200);
        expect(done.body.pendingApproval).toBeNull();
        expect(done.body.reply).toMatch(/^Done: Sent/);
        expect(done.body.attachments).toEqual([{ type: 'action_result', action: 'send_inquiry', ok: true, propertyId: String(listing._id), propertyTitle: 'Garden flat' }]);

        const inquiry = await PropertyInquiry.findOne().lean();
        expect(inquiry).toMatchObject({ email: user.email, phone: '01011112222', message: MESSAGE });
        expect(String(inquiry.agent)).toBe(String(owner._id));
        expect(sendEmail.mock.calls.map(([o]) => o.to)).toEqual([owner.email]);

        // Nothing waits any more: a second decision is refused
        await resume(token, { threadId, decisions: [{ type: 'approve' }] }).expect(409);
    });

    it('does nothing when the user declines, and tells the model why', async () =>
    {
        const { listing, token } = await setup();
        useScript([
            toolCall('send_inquiry', { propertyId: String(listing._id), message: MESSAGE }),
            (messages) => reply(`OK, not sent. (${lastToolText(messages)})`),
        ]);
        const threadId = newThread();
        await chat(token, { threadId, message: 'contact the owner' }).expect(200);

        const done = await resume(token, { threadId, decisions: [{ type: 'reject', message: 'I will call them myself' }] }).expect(200);
        expect(done.body.reply).toBe('OK, not sent. (I will call them myself)');
        expect(done.body.attachments).toEqual([]);
        expect(await PropertyInquiry.countDocuments()).toBe(0);
    });

    it('saves a search alert after approval, as the signed-in user', async () =>
    {
        const { user, token } = await setup();
        useScript([
            toolCall('save_search', { name: 'شقق إيجار طنطا', category: 'rent', city: 'طنطا', maxPrice: 5000 }),
            () => reply('Saved.'),
        ]);
        const threadId = newThread();
        const asked = await chat(token, { threadId, message: 'tell me when a cheap flat in Tanta comes up' }).expect(200);
        expect(asked.body.pendingApproval.actions[0].name).toBe('save_search');
        expect(await SavedSearch.countDocuments()).toBe(0);

        await resume(token, { threadId, decisions: [{ type: 'approve' }] }).expect(200);
        const saved = await SavedSearch.findOne().lean();
        expect(String(saved.user)).toBe(String(user._id));
        expect(saved.filters).toEqual({ category: 'rent', city: 'طنطا', maxPrice: 5000 });
    });

    it('does not ask a guest to approve: the tool tells them to sign in', async () =>
    {
        const { listing } = await setup();
        useScript([
            toolCall('send_inquiry', { propertyId: String(listing._id), message: MESSAGE }),
            (messages) => reply(lastToolText(messages)),
        ]);
        const res = await request(app).post(`${API}/agent/chat`).send({ language: 'en', threadId: newThread(), message: 'contact the owner' }).expect(200);
        expect(res.body.pendingApproval).toBeNull();
        expect(res.body.reply).toMatch(/not signed in/);
        expect(await PropertyInquiry.countDocuments()).toBe(0);
    });

    it("keeps one user's pending action out of another user's reach, and checks the decisions", async () =>
    {
        const { listing, token } = await setup();
        const stranger = tokenFor(await makeUser());
        useScript([toolCall('send_inquiry', { propertyId: String(listing._id), message: MESSAGE }), () => reply('Sent.')]);
        const threadId = newThread();
        await chat(token, { threadId, message: 'contact the owner' }).expect(200);

        await resume(stranger, { threadId, decisions: [{ type: 'approve' }] }).expect(409);
        await resume(token, { threadId, decisions: [{ type: 'approve' }, { type: 'approve' }] }).expect(400);
        await resume(token, { threadId, decisions: [{ type: 'edit' }] }).expect(400);
        expect(await PropertyInquiry.countDocuments()).toBe(0);
    });

    it('streams the approval request, then the rest of the turn after the decision', async () =>
    {
        const { listing, token } = await setup();
        useScript([
            toolCall('send_inquiry', { propertyId: String(listing._id), message: MESSAGE }),
            () => reply('Your message was sent to the owner.'),
        ], { stream: true });
        const threadId = newThread();

        const first = parseSSE((await request(app).post(`${API}/agent/chat/stream`).set(auth(token))
            .send({ language: 'en', threadId, message: 'contact the owner' }).expect(200)).text);
        expect(first.filter((e) => e.event === 'approval').map((e) => e.data.actions[0].name)).toEqual(['send_inquiry']);
        expect(first.at(-1)).toMatchObject({ event: 'done', data: { pendingApproval: { actions: [{ name: 'send_inquiry' }] } } });

        const second = parseSSE((await request(app).post(`${API}/agent/chat/resume/stream`).set(auth(token))
            .send({ language: 'en', threadId, decisions: [{ type: 'approve' }] }).expect(200)).text);
        const events = second.map((e) => e.event);
        expect(events).toContain('attachment');
        expect(events).not.toContain('approval');
        expect(second.at(-1).data).toMatchObject({ reply: 'Your message was sent to the owner.', pendingApproval: null });
        expect(second.at(-1).data.attachments).toHaveLength(1);
        expect(await PropertyInquiry.countDocuments()).toBe(1);
    });
});
