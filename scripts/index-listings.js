// Brings the semantic search index in line with the database: embeds every published listing
// whose text changed (or was never indexed) and removes entries of listings that are no longer
// public. Safe to run again at any time; unchanged listings cost no model call.
//   node scripts/index-listings.js            (needs MONGODB_URI and GEMINI_API_KEY)
import '../utils/loadEnv.js'; // must stay the first import
import mongoose from 'mongoose';
import connectDB from '../DB/connection.js';
import Property from '../Model/PropertyModel.js';
import ListingEmbedding from '../Model/ListingEmbeddingModel.js';
import { getEmbedder } from '../services/ai/embeddings.js';
import { indexListing, removeListing } from '../services/ai/listingIndex.js';

if (!(await getEmbedder()))
{
    console.error('GEMINI_API_KEY is not set: nothing can be embedded.');
    process.exit(1);
}

await connectDB();
const counts = { indexed: 0, unchanged: 0, removed: 0, failed: 0 };

// One at a time: stays well inside the embedding API's rate limits
for await (const { _id } of Property.find({ isApproved: true, isActive: true }).select('_id').lean().cursor())
{
    try
    {
        const { status } = await indexListing(_id);
        counts[status] = (counts[status] ?? 0) + 1;
    }
    catch (error)
    {
        counts.failed += 1;
        console.error(`Listing ${_id}: ${error.message}`);
    }
}

const indexedIds = await ListingEmbedding.distinct('property');
const stillPublic = new Set((await Property.find({ _id: { $in: indexedIds }, isApproved: true, isActive: true }).distinct('_id')).map(String));
const orphans = indexedIds.filter((id) => !stillPublic.has(String(id)));
if (orphans.length) await removeListing(orphans);
counts.removed += orphans.length;

console.log(`Search index: ${counts.indexed} embedded, ${counts.unchanged} unchanged, ${counts.removed} removed, ${counts.failed} failed.`);
await mongoose.disconnect();
process.exit(counts.failed ? 1 : 0);
