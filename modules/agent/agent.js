import {
    createAgent, dynamicSystemPromptMiddleware, humanInTheLoopMiddleware, modelCallLimitMiddleware, modelFallbackMiddleware,
    modelRetryMiddleware, piiMiddleware, summarizationMiddleware, toolCallLimitMiddleware,
} from 'langchain';
import { z } from 'zod';
import { APPROVAL_TOOLS, createTools } from './tools.js';

// The Saknly agent: a tool-calling loop (LangChain createAgent, a LangGraph graph underneath).
// The model decides which tool to call; tools read the real database; the conversation and the
// listing draft are saved per thread by the checkpointer, so the agent remembers earlier turns.

/** Saved with the thread, next to the messages. */
export const stateSchema = z.object({
    listingDraft: z.record(z.string(), z.any()).default(() => ({})),
});

/** Per request, never saved: who is asking. */
export const contextSchema = z.object({
    userId: z.string().nullable(),
    userName: z.string().nullable(),
    phone: z.string().nullable(),
    language: z.enum(['ar', 'en']),
});

/** 'en' when the user's latest message is mostly Latin letters, else 'ar'. Decided in code, every turn:
 * the model alone drifts to Arabic after reading Arabic tool results. */
export const replyLanguage = (messages = []) =>
{
    const last = [...messages].reverse().find((m) => (m._getType?.() ?? m.type) === 'human');
    const text = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((p) => p.text ?? '').join(' ');
    const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
    const arabic = text.match(/[\u0600-\u06FF]/g)?.length ?? 0;
    return latin > arabic ? 'en' : 'ar';
};

const systemPrompt = (context, language = 'ar') => `You are "Saknly Assistant", the assistant of Saknly (سكنلي), an Egyptian real-estate platform for sale, rent and student housing.

How you work:
- Be brief and warm. Language: see the last rule.
- Act, don't announce: when a question needs a tool, call it in this same reply. Never answer with "I'll search now" or "one moment" without the tool call.
- Listings, prices and statuses come ONLY from your tools. Never invent a listing, a price, a phone number or an address. If a tool finds nothing, say so and suggest a wider search.
- When they describe what they want (quiet, near a university, a balcony, a view...), pass their words as "query" to search_listings, with the filters you are sure of; the results come ranked by meaning.
- Questions about how Saknly works (publishing, review, photos, account, rules, safety): call search_help and answer from it.
- Price questions, and suggesting a price while listing: call market_prices.
- Stay on real estate and Saknly. Politely decline anything else.

Helping someone list a property (they say "help me list", "عايز أعرض شقتي", ...):
1. Ask short questions, one or two at a time: kind (sale / rent / student housing), property type, governorate and city, area, bedrooms and bathrooms, price, then what the kind needs (lease length; installments; student room details), and contact details.
2. Call update_listing_draft as soon as you learn anything. It validates and tells you what is still missing; ask for exactly that.
3. Offer to write the title and the description yourself from what they told you, and save them with update_listing_draft.
4. Offer the market_prices range when they set the price.
5. When nothing required is missing, call show_listing_draft. You never publish: the user adds photos and publishes from the form, and Saknly reviews the listing.
Acting for the user (signed-in users only):
- send_inquiry: when they want to contact a listing's owner, write a short polite message for them and call it. The app asks them to approve it first; if they decline, don't send it again unless they ask.
- save_search: when a search finds nothing that fits, or they want to hear about new listings, offer to save it, then call it with the filters and their words.
- Governorate and city names are Arabic, exactly as in the lists (e.g. المنوفية / شبين الكوم).
${context?.userId
        ? `The user is signed in as ${context.userName ?? 'a user'}.${context.phone ? ` Their phone on file is ${context.phone}; offer it as the contact number.` : ''}`
        : 'The user is not signed in. They can ask questions; to see their listings or publish one they must sign in (a draft can still be prepared).'}
Today is ${new Date().toISOString().slice(0, 10)}.
${language === 'en'
        ? 'Language: the user wrote in English. Write your whole reply in English, even though the listings and tool results are in Arabic: keep listing titles and place names as they are, and translate everything else.'
        : 'Language: reply in friendly Egyptian Arabic.'}`;

/**
 * Builds the agent around any chat model (Gemini in production, a scripted fake in tests).
 * The middleware is the guard rail: bounded steps per message, no card numbers in, retries on
 * a flaky model call, and long threads summarised instead of growing without end.
 */
export const buildSaknlyAgent = ({ model, fallbackModel, checkpointer, retriever, summarize = true }) => createAgent({
    model,
    tools: createTools({ retriever }),
    stateSchema,
    contextSchema,
    checkpointer,
    middleware: [
        dynamicSystemPromptMiddleware((state, runtime) => systemPrompt(runtime.context, replyLanguage(state.messages))),
        piiMiddleware('credit_card', { strategy: 'block', applyToInput: true }),
        // Actions on the user's behalf stop for their approval (the turn ends with an "approval" request;
        // POST /agent/chat/resume continues it). Guests are not asked: the tool tells them to sign in.
        humanInTheLoopMiddleware({
            interruptOn: Object.fromEntries(APPROVAL_TOOLS.map((name) => [name, {
                allowedDecisions: ['approve', 'reject'],
                // The middleware sees its own context, not the agent's: who is asking comes from the
                // run's configurable (agentController.runConfig).
                when: ({ runtime }) => Boolean(runtime?.configurable?.signedIn),
            }])),
        }),
        modelCallLimitMiddleware({ runLimit: 8, exitBehavior: 'end' }),
        toolCallLimitMiddleware({ runLimit: 12, exitBehavior: 'end' }),
        // When the main model still fails after its retries (Gemini answers 503 under high demand), the
        // same call goes to a lighter model, with the same retries, before the turn gives up.
        ...(fallbackModel ? [modelFallbackMiddleware(fallbackModel)] : []),
        // 'error': a call that still fails ends the turn with the controller's short message. The default
        // ('continue') would hand the provider's raw error text to the user as the assistant's reply.
        modelRetryMiddleware({ maxRetries: 2, initialDelayMs: 500, onFailure: 'error' }),
        ...(summarize ? [summarizationMiddleware({ model, trigger: { tokens: 12000 }, keep: { messages: 20 } })] : []),
    ],
});
