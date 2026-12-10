import mongoose from 'mongoose';
import Property from '../../Model/PropertyModel.js';
import ListingEmbedding from '../../Model/ListingEmbeddingModel.js';
import SavedSearch, { MAX_NOTIFIED, MAX_SAVED_SEARCHES } from '../../Model/SavedSearchModel.js';
import User from '../../Model/UserModel.js';
import { dispatchEmail } from '../notify.js';
import logger from '../../utils/logger.js';
import { cosineSimilarity, getEmbedder } from './embeddings.js';

// Saved-search alerts: when a listing is published, every active saved search whose filters it
// meets, and whose description (if any) it matches by meaning, gets one email about it.

/** Similarity a listing must reach to match a saved search's description (Gemini, 768 dims). */
export const ALERT_SIMILARITY = 0.66;

export class SavedSearchError extends Error
{
    constructor(message, status = 400)
    {
        super(message);
        this.status = status;
    }
}

const clean = (filters = {}) => Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** Creates a saved search for a user (the API route and the agent's tool both use this). */
export const createSavedSearch = async (userId, { name, query, filters = {} }) =>
{
    const q = query?.trim() || undefined;
    const f = clean(filters);
    if (!q && !Object.keys(f).length) throw new SavedSearchError('A saved search needs a description or at least one filter');
    if (await SavedSearch.countDocuments({ user: userId }) >= MAX_SAVED_SEARCHES)
        throw new SavedSearchError(`You can keep up to ${MAX_SAVED_SEARCHES} saved searches. Delete one first.`, 409);

    let queryVector;
    if (q)
    {
        const embedder = await getEmbedder();
        if (embedder)
        {
            const vector = await embedder.embedQuery(q);
            if (Array.isArray(vector) && vector.length) queryVector = vector;
        }
    }
    const saved = await SavedSearch.create({ user: userId, name: name?.trim() || q || 'بحث محفوظ', query: q, queryVector, filters: f });
    return saved.toObject({ versionKey: false, transform: (_, ret) => { delete ret.queryVector; delete ret.notified; return ret; } });
};

/** Mongo conditions: saved searches whose structured filters this listing meets (an unset filter matches anything). */
const searchesMatching = (p) =>
{
    const anyOr = (path, value) => ({ $or: [{ [path]: { $exists: false } }, { [path]: null }, { [path]: value }] });
    return {
        active: true,
        user: { $ne: p.owner },
        notified: { $ne: p._id },
        $and: [
            anyOr('filters.category', p.category),
            anyOr('filters.type', p.type),
            anyOr('filters.governorate', p.location?.governorate),
            anyOr('filters.city', p.location?.city),
            { $or: [{ 'filters.minPrice': { $exists: false } }, { 'filters.minPrice': null }, { 'filters.minPrice': { $lte: p.price } }] },
            { $or: [{ 'filters.maxPrice': { $exists: false } }, { 'filters.maxPrice': null }, { 'filters.maxPrice': { $gte: p.price } }] },
            { $or: [{ 'filters.minBedrooms': { $exists: false } }, { 'filters.minBedrooms': null }, { 'filters.minBedrooms': { $lte: p.bedrooms ?? 0 } }] },
        ],
    };
};

/**
 * Emails the owners of matching saved searches about a newly public listing. Idempotent: each
 * search records the listings it was told about, so a retried or repeated job sends nothing twice.
 */
export const alertSavedSearches = async (propertyId) =>
{
    const p = await Property.findOne({ _id: propertyId, isApproved: true, isActive: true }).lean();
    if (!p) return { status: 'skipped', sent: 0 };

    const candidates = await SavedSearch.find(searchesMatching(p)).select('+queryVector').lean();
    if (!candidates.length) return { status: 'none', sent: 0 };

    const listingVector = (await ListingEmbedding.findOne({ property: p._id }).select('vector').lean())?.vector;
    const matches = candidates.filter((s) =>
    {
        if (!s.query) return true;
        // A description needs both vectors to compare; without them it is not a confident match
        if (!s.queryVector?.length || !listingVector?.length) return false;
        return cosineSimilarity(s.queryVector, listingVector) >= ALERT_SIMILARITY;
    });

    let sent = 0;
    for (const search of matches)
    {
        // Claim the listing for this search first: a parallel job cannot email it twice
        const claimed = await SavedSearch.updateOne(
            { _id: search._id, notified: { $ne: p._id } },
            { $push: { notified: { $each: [p._id], $slice: -MAX_NOTIFIED } }, $set: { lastNotifiedAt: new Date() } },
        );
        if (!claimed.modifiedCount) continue;
        const user = await User.findById(search.user).select('email userName firstName').lean();
        if (!user?.email) continue;
        await dispatchEmail('savedSearch.match', {
            email: user.email,
            name: user.firstName || user.userName,
            searchName: search.name,
            propertyId: String(p._id),
            title: p.title,
            price: p.price,
            category: p.category,
            city: p.location?.city,
            governorate: p.location?.governorate,
        });
        sent += 1;
    }
    if (sent) logger.info(`Saved-search alerts for listing ${propertyId}: ${sent} sent`);
    return { status: 'matched', sent };
};

export const isValidId = (id) => mongoose.isValidObjectId(id);
