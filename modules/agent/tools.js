import { tool } from 'langchain';
import { Command } from '@langchain/langgraph';
import { ToolMessage } from '@langchain/core/messages';
import { z } from 'zod';
import Property, { GOVERNORATES, PROPERTY_TYPES } from '../../Model/PropertyModel.js';
import { PUBLIC_PROPERTY_FILTER } from '../Property/propertyController.js';
import { draftFields, mergeDraft, missingFields } from './listingDraft.js';
import { semanticSearch } from '../../services/ai/listingIndex.js';
import User from '../../Model/UserModel.js';
import { createInquiry, InquiryError } from '../../services/inquiries.js';
import { createSavedSearch, SavedSearchError } from '../../services/ai/savedSearchAlerts.js';

// The agent's tools. Each returns [text for the model, artifact for the app]: the model reads a
// compact summary, and the app renders the artifact (listing cards, price stats, the draft) without
// the model ever retyping prices or ids. Listing data only ever comes from these tools.

const CARD_FIELDS = 'title price category type location.city location.governorate bedrooms bathrooms area images isNegotiable status views createdAt';
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A listing as the app's cards need it: the cover photo only. */
const toCard = (p) =>
{
    const cover = p.images?.find((img) => img.isMain) ?? p.images?.[0];
    return { ...p, _id: String(p._id), images: cover ? [cover] : [] };
};

const line = (p) =>
    `- id ${p._id}: ${p.title} | ${p.type} | ${p.category} | ${p.price} EGP | ${p.location?.city}، ${p.location?.governorate} | ${p.bedrooms} bd, ${p.bathrooms} ba, ${p.area} m²`;

const searchListings = tool(
    async ({ query, category, type, governorate, city, minPrice, maxPrice, minBedrooms, keywords, limit }) =>
    {
        // A description of what they want: rank by meaning within the filters (RAG retrieval)
        if (query)
        {
            const hits = await semanticSearch({
                query, k: limit, fields: CARD_FIELDS,
                filters: { category, type, governorate, city, minPrice, maxPrice, minBedrooms },
            });
            if (hits)
            {
                if (!hits.length) return ['No published listings match these filters. Suggest loosening one (area, price or type).', { type: 'listings', items: [] }];
                const listings = hits.map((h) => h.listing);
                return [
                    `The ${listings.length} published listings closest to "${query}", best first (the app shows them as cards). Check each against what they asked; say plainly if none is a good fit:\n${listings.map(line).join('\n')}`,
                    { type: 'listings', items: listings.map(toCard), ranking: 'semantic' },
                ];
            }
            keywords ??= query; // no embedding model configured: plain keyword matching
        }
        const filter = { ...PUBLIC_PROPERTY_FILTER };
        if (category) filter.category = category;
        if (type) filter.type = type;
        if (governorate) filter['location.governorate'] = governorate;
        if (city) filter['location.city'] = city;
        if (minPrice || maxPrice) filter.price = { ...(minPrice && { $gte: minPrice }), ...(maxPrice && { $lte: maxPrice }) };
        if (minBedrooms) filter.bedrooms = { $gte: minBedrooms };
        if (keywords)
        {
            const pattern = { $regex: escapeRegex(keywords.trim()), $options: 'i' };
            filter.$or = [{ title: pattern }, { description: pattern }, { 'location.address': pattern }, { 'location.district': pattern }];
        }
        const [listings, total] = await Promise.all([
            Property.find(filter).sort({ createdAt: -1 }).limit(limit).select(CARD_FIELDS).lean(),
            Property.countDocuments(filter),
        ]);
        if (!listings.length) return ['No published listings match. Suggest loosening a filter (area, price or type).', { type: 'listings', items: [] }];
        return [
            `${total} published listings match; showing ${listings.length} (the app shows them as cards, so don't repeat every detail):\n${listings.map(line).join('\n')}`,
            { type: 'listings', items: listings.map(toCard) },
        ];
    },
    {
        name: 'search_listings',
        description: 'Search published Saknly listings by kind, type, place, price and bedrooms, and by meaning with `query`. Use it for any question about available properties; never describe listings that did not come from a tool.',
        schema: z.object({
            query: z.string().max(200).optional().describe('What they are looking for in their own words, beyond the filters, e.g. "quiet flat with a balcony near Cairo University". Ranks listings by meaning.'),
            category: z.enum(['sale', 'rent', 'student']).optional(),
            type: z.enum(Object.values(PROPERTY_TYPES)).optional(),
            governorate: z.enum(GOVERNORATES).optional(),
            city: z.string().optional().describe('Arabic city name'),
            minPrice: z.number().min(1).optional(),
            maxPrice: z.number().min(1).optional(),
            minBedrooms: z.number().int().min(1).optional(),
            keywords: z.string().max(60).optional().describe('Exact words to find in the title, description or address, e.g. a street name'),
            limit: z.number().int().min(1).max(10).default(5),
        }),
        responseFormat: 'content_and_artifact',
    },
);

const getListing = tool(
    async ({ id }) =>
    {
        if (!/^[0-9a-f]{24}$/i.test(id)) return ['That is not a listing id.', null];
        const p = await Property.findOne({ _id: id, ...PUBLIC_PROPERTY_FILTER })
            .select(`${CARD_FIELDS} description amenities floor totalFloors location paymentMethod downPayment installmentPeriodInYears leaseDuration deposit studentHousingDetails`)
            .lean();
        if (!p) return ['No published listing has this id.', null];
        const details = [line(p), `Description: ${p.description}`, p.amenities?.length && `Amenities: ${p.amenities.join('، ')}`,
            p.paymentMethod && `Payment: ${p.paymentMethod}${p.downPayment ? `, down payment ${p.downPayment} EGP over ${p.installmentPeriodInYears} years` : ''}`,
            p.leaseDuration && `Lease: ${p.leaseDuration} months${p.deposit ? `, deposit ${p.deposit} EGP` : ''}`,
            p.studentHousingDetails?.roomType && `Student housing: ${p.studentHousingDetails.roomType} room, ${p.studentHousingDetails.studentsPerRoom} per room, for ${p.studentHousingDetails.genderPolicy}`]
            .filter(Boolean).join('\n');
        return [details, { type: 'listings', items: [toCard(p)] }];
    },
    {
        name: 'get_listing',
        description: 'Full details of one published listing by id (from search_listings).',
        schema: z.object({ id: z.string() }),
        responseFormat: 'content_and_artifact',
    },
);

const marketPrices = tool(
    async ({ category, type, governorate, city }) =>
    {
        const filter = { ...PUBLIC_PROPERTY_FILTER, category };
        if (type) filter.type = type;
        if (governorate) filter['location.governorate'] = governorate;
        if (city) filter['location.city'] = city;
        const prices = (await Property.find(filter).select('price').lean()).map((p) => p.price).sort((a, b) => a - b);
        if (prices.length < 3)
            return [`Only ${prices.length} published listings match: too few for a fair price range. Try the governorate instead of the city.`, null];
        const median = prices.length % 2 ? prices[(prices.length - 1) / 2] : Math.round((prices[prices.length / 2 - 1] + prices[prices.length / 2]) / 2);
        const stats = { type: 'prices', category, propertyType: type ?? null, place: city ?? governorate ?? null, count: prices.length, min: prices[0], median, max: prices.at(-1) };
        return [`Published ${category} prices${type ? ` for ${type}` : ''}${stats.place ? ` in ${stats.place}` : ''}: ${prices.length} listings, min ${stats.min}, median ${median}, max ${stats.max} EGP${category === 'sale' ? '' : ' per month'}.`, stats];
    },
    {
        name: 'market_prices',
        description: 'The price range (min, median, max) of published listings like this one. Use it to answer price questions and to suggest a fair price while listing a property.',
        schema: z.object({
            category: z.enum(['sale', 'rent', 'student']),
            type: z.enum(Object.values(PROPERTY_TYPES)).optional(),
            governorate: z.enum(GOVERNORATES).optional(),
            city: z.string().optional(),
        }),
        responseFormat: 'content_and_artifact',
    },
);

const myListings = tool(
    async (_, runtime) =>
    {
        const userId = runtime.context?.userId;
        if (!userId) return ['The user is not signed in. Ask them to sign in to see their listings.', null];
        const listings = await Property.find({ owner: userId }).sort({ createdAt: -1 }).limit(10)
            .select(`${CARD_FIELDS} isApproved isActive`).lean();
        if (!listings.length) return ['The user has no listings yet. Offer to help them list one.', null];
        const state = (p) => (p.isApproved && p.isActive ? 'published' : p.status === 'pending' ? 'under review' : 'not published');
        return [listings.map((p) => `${line(p)} | ${state(p)}`).join('\n'), { type: 'listings', items: listings.map(toCard) }];
    },
    {
        name: 'my_listings',
        description: "The signed-in user's own listings and whether each is published, under review or not published.",
        schema: z.object({}),
        responseFormat: 'content_and_artifact',
    },
);

const searchHelp = (retriever) => tool(
    async ({ question }) =>
    {
        const results = await retriever.retrieve(question, 3);
        if (!results.length) return 'Nothing in the help pages answers this. Say so, and suggest the Contact us form.';
        return results.map(({ doc }) => `[${doc.title}]\n${doc.text}`).join('\n\n');
    },
    {
        name: 'search_help',
        description: 'Look up how Saknly works: publishing and review, photos, editing and deleting, sale/rent/student rules, the account, safety tips, contacting Saknly. Answer such questions only from what this returns.',
        schema: z.object({ question: z.string().max(300) }),
    },
);

const updateListingDraft = tool(
    async (changes, runtime) =>
    {
        const { draft, problems, missing } = mergeDraft(runtime.state?.listingDraft ?? {}, changes);
        const summary = [
            problems.length ? `Not saved:\n${problems.map((p) => `- ${p}`).join('\n')}` : 'Saved.',
            missing.length ? `Still needed: ${missing.join(', ')}. Ask for them one or two at a time.` : 'Every required field is filled: call show_listing_draft.',
        ].join('\n');
        return new Command({
            update: {
                listingDraft: draft,
                messages: [new ToolMessage({ content: summary, tool_call_id: runtime.toolCallId, name: 'update_listing_draft' })],
            },
        });
    },
    {
        name: 'update_listing_draft',
        description: 'Save details of the property the user wants to list, as soon as they give them. Send only the fields you just learned. The reply says what is still needed.',
        schema: draftFields,
    },
);

const showListingDraft = tool(
    async (_, runtime) =>
    {
        const draft = runtime.state?.listingDraft ?? {};
        const missing = missingFields(draft);
        return [
            missing.length
                ? `Shown to the user as a draft with these still missing: ${missing.join(', ')}. They can finish them in the form.`
                : 'Shown to the user. Tell them to tap "Review and add photos": they add at least one photo and publish from the form, and the listing then waits for review.',
            { type: 'listing_draft', draft, missing },
        ];
    },
    {
        name: 'show_listing_draft',
        description: 'Show the user the listing prepared so far as a card that opens the listing form with everything filled in. The agent never publishes: the user adds photos and publishes.',
        schema: z.object({}),
        responseFormat: 'content_and_artifact',
    },
);

// Actions with an effect outside the conversation. Each one pauses for the user's approval first
// (humanInTheLoopMiddleware in agent.js): the model proposes, the user approves or declines.

const sendInquiry = tool(
    async ({ propertyId, message }, runtime) =>
    {
        const userId = runtime.context?.userId;
        if (!userId) return ['The user is not signed in. Ask them to sign in to contact the owner.', null];
        const user = await User.findById(userId).select('userName firstName lastName email phone').lean();
        if (!user?.phone) return ['The user has no phone number on their account. Ask them to add one in their profile, or to use the contact form on the listing page.', null];
        try
        {
            const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.userName;
            const inquiry = await createInquiry({ propertyId, name, email: user.email, phone: user.phone, message });
            return [
                'Sent. The owner received the message with the user\'s name, email and phone, and will contact them.',
                { type: 'action_result', action: 'send_inquiry', ok: true, propertyId, propertyTitle: inquiry.property?.title ?? null },
            ];
        }
        catch (error)
        {
            if (error instanceof InquiryError) return [`Not sent: ${error.message}.`, { type: 'action_result', action: 'send_inquiry', ok: false }];
            throw error;
        }
    },
    {
        name: 'send_inquiry',
        description: 'Send a message to the owner of a published listing on the user\'s behalf, with their name, email and phone from their account. Only for signed-in users who asked to contact the owner. The user approves it before it is sent.',
        schema: z.object({
            propertyId: z.string().regex(/^[0-9a-f]{24}$/i).describe('The listing id, from search_listings or get_listing'),
            message: z.string().min(10).max(1000).describe('The message to the owner, in the user\'s language, written from the user\'s side (e.g. asking about availability and a viewing time)'),
        }),
        responseFormat: 'content_and_artifact',
    },
);

const saveSearch = tool(
    async ({ name, query, ...filters }, runtime) =>
    {
        const userId = runtime.context?.userId;
        if (!userId) return ['The user is not signed in. Ask them to sign in to save a search.', null];
        try
        {
            const saved = await createSavedSearch(userId, { name, query, filters });
            return [
                `Saved as "${saved.name}". The user gets an email when a matching listing is published, and can stop it any time.`,
                { type: 'action_result', action: 'save_search', ok: true, name: saved.name },
            ];
        }
        catch (error)
        {
            if (error instanceof SavedSearchError) return [`Not saved: ${error.message}`, { type: 'action_result', action: 'save_search', ok: false }];
            throw error;
        }
    },
    {
        name: 'save_search',
        description: 'Save a search so the user gets an email when a matching listing is published. Offer it when a search finds nothing good, or when they ask to be told about new listings. The user approves it before it is saved.',
        schema: z.object({
            name: z.string().max(80).describe('A short Arabic name for the search, e.g. "شقق إيجار في طنطا"'),
            query: z.string().max(200).optional().describe('What they want in their own words, matched by meaning'),
            category: z.enum(['sale', 'rent', 'student']).optional(),
            type: z.enum(Object.values(PROPERTY_TYPES)).optional(),
            governorate: z.enum(GOVERNORATES).optional(),
            city: z.string().optional().describe('Arabic city name'),
            minPrice: z.number().min(1).optional(),
            maxPrice: z.number().min(1).optional(),
            minBedrooms: z.number().int().min(1).max(10).optional(),
        }),
        responseFormat: 'content_and_artifact',
    },
);

/** Tools that act on the user's behalf: each call waits for their approval. */
export const APPROVAL_TOOLS = ['send_inquiry', 'save_search'];

export const createTools = ({ retriever }) => [
    searchListings, getListing, marketPrices, myListings, searchHelp(retriever), updateListingDraft, showListingDraft,
    sendInquiry, saveSearch,
];
