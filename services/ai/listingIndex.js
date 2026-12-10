import crypto from 'node:crypto';
import Property from '../../Model/PropertyModel.js';
import ListingEmbedding from '../../Model/ListingEmbeddingModel.js';
import { cosineSimilarity, getEmbedder } from './embeddings.js';

// Semantic search over published listings (the retrieval in the agent's RAG).
//
// Indexing: each published listing is embedded from a text that describes it (listingText) and
// stored in ListingEmbedding with the fields searches filter on. Called by the AI worker when a
// listing is published, edited, unpublished or deleted (services/ai/pipeline.js).
//
// Search is hybrid: structured filters (category, place, price, bedrooms) narrow the candidates,
// the query vector ranks them, and the results are re-checked against Property so a listing that
// stopped being public since it was indexed is never returned.
//
// Two backends with the same results contract:
//   VECTOR_SEARCH=atlas  MongoDB Atlas Vector Search ($vectorSearch on the listing_vectors index,
//                        created by scripts/create-vector-index.js)
//   default (local)      cosine similarity in the process over the filtered candidates: for local
//                        development, tests and a small catalogue (up to LOCAL_CANDIDATES listings)

export const VECTOR_INDEX = 'listing_vectors';
const LOCAL_CANDIDATES = 5000;
// Same rule as PUBLIC_PROPERTY_FILTER in the property controller (not imported: it imports this pipeline)
const PUBLIC = Object.freeze({ isApproved: true, isActive: true });

const CATEGORY = { sale: 'for sale / للبيع', rent: 'for rent / للإيجار', student: 'student housing / سكن طلاب' };

/** The text a listing is embedded from: what a person would search for, in both languages. */
export const listingText = (p) =>
{
    const student = p.studentHousingDetails ?? {};
    return [
        p.title,
        `${CATEGORY[p.category] ?? p.category} · ${p.type}`,
        [p.location?.governorate, p.location?.city, p.location?.district].filter(Boolean).join(' - '),
        p.location?.address,
        `${p.price} EGP${p.isNegotiable ? ' (negotiable / قابل للتفاوض)' : ''}`,
        `${p.area} m² · ${p.bedrooms} bedrooms · ${p.bathrooms} bathrooms${p.floor != null ? ` · floor ${p.floor}` : ''}`,
        p.amenities?.length && `Amenities: ${p.amenities.join(', ')}`,
        student.isEnabled && [
            student.roomType && `${student.roomType} room`,
            student.studentsPerRoom && `${student.studentsPerRoom} per room`,
            student.genderPolicy && `for ${student.genderPolicy}`,
            student.nearbyUniversities?.length && `near ${student.nearbyUniversities.map((u) => u.name ?? u).join(', ')}`,
        ].filter(Boolean).join(' · '),
        p.description,
    ].filter(Boolean).join('\n');
};

const filterFields = (p) => ({
    category: p.category,
    type: p.type,
    governorate: p.location?.governorate,
    city: p.location?.city,
    price: p.price,
    bedrooms: p.bedrooms,
});

const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** Removes listings from the index (unpublished, denied, deleted): one id or a list. */
export const removeListing = (propertyIds) => ListingEmbedding.deleteMany({ property: { $in: [].concat(propertyIds) } });

/**
 * Brings the index entry of one listing up to date: embeds it when it is public and its text
 * changed, removes it when it is no longer public. Safe to repeat (queue redeliveries).
 * Returns { status: 'indexed' | 'unchanged' | 'removed' | 'skipped' }.
 */
export const indexListing = async (propertyId) =>
{
    const p = await Property.findById(propertyId).lean();
    if (!p || !(p.isApproved && p.isActive))
    {
        await removeListing(propertyId);
        return { status: 'removed' };
    }

    const embedder = await getEmbedder();
    if (!embedder) return { status: 'skipped', reason: 'no embedding model configured' };

    const text = listingText(p);
    const textHash = hashOf(`${embedder.model}\n${text}`);
    const fields = filterFields(p);
    const existing = await ListingEmbedding.findOne({ property: p._id }).select('textHash').lean();
    if (existing?.textHash === textHash)
    {
        await ListingEmbedding.updateOne({ property: p._id }, { $set: fields });
        return { status: 'unchanged' };
    }

    const [vector] = await embedder.embedDocuments([text]);
    assertVector(vector);
    await ListingEmbedding.updateOne(
        { property: p._id },
        { $set: { vector, textHash, model: embedder.model, ...fields } },
        { upsert: true },
    );
    return { status: 'indexed' };
};

// The LangChain Gemini client turns a failed batch (a bad key, a quota error) into empty vectors
// instead of throwing, so an empty result is a failure, never something to store or rank by
function assertVector(vector)
{
    if (!Array.isArray(vector) || vector.length === 0) throw new Error('The embedding model returned no vector');
}

/** Search filters on ListingEmbedding fields (the same names the agent's search tool uses). */
const toFilter = ({ category, type, governorate, city, minPrice, maxPrice, minBedrooms } = {}) =>
{
    const filter = {};
    if (category) filter.category = category;
    if (type) filter.type = type;
    if (governorate) filter.governorate = governorate;
    if (city) filter.city = city;
    if (minPrice || maxPrice) filter.price = { ...(minPrice && { $gte: minPrice }), ...(maxPrice && { $lte: maxPrice }) };
    if (minBedrooms) filter.bedrooms = { $gte: minBedrooms };
    return filter;
};

const localSearch = async (queryVector, filter, k) =>
{
    const candidates = await ListingEmbedding.find(filter).select('property vector').limit(LOCAL_CANDIDATES).lean();
    return candidates
        .map((c) => ({ property: c.property, score: cosineSimilarity(queryVector, c.vector) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, k);
};

const atlasSearch = (queryVector, filter, k) => ListingEmbedding.aggregate([
    {
        $vectorSearch: {
            index: VECTOR_INDEX,
            path: 'vector',
            queryVector,
            numCandidates: Math.max(100, k * 20),
            limit: k,
            ...(Object.keys(filter).length && { filter }),
        },
    },
    { $project: { property: 1, score: { $meta: 'vectorSearchScore' } } },
]);

/**
 * The `k` published listings closest in meaning to `query` among those matching `filters`,
 * best first: [{ listing (lean, with `fields` selected), score }]. Null when no embedding model
 * is configured, so the caller can fall back to keyword search.
 */
export const semanticSearch = async ({ query, filters, k = 5, fields }) =>
{
    const embedder = await getEmbedder();
    if (!embedder) return null;

    const queryVector = await embedder.embedQuery(query);
    assertVector(queryVector);
    const filter = toFilter(filters);
    const hits = process.env.VECTOR_SEARCH === 'atlas'
        ? await atlasSearch(queryVector, filter, k)
        : await localSearch(queryVector, filter, k);
    if (!hits.length) return [];

    const listings = await Property.find({ _id: { $in: hits.map((h) => h.property) }, ...PUBLIC }).select(fields).lean();
    const byId = new Map(listings.map((l) => [String(l._id), l]));
    return hits.filter((h) => byId.has(String(h.property))).map((h) => ({ listing: byId.get(String(h.property)), score: h.score }));
};
