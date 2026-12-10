// Creates the Atlas Vector Search index the semantic listing search uses when VECTOR_SEARCH=atlas.
// Run once per Atlas cluster (free M0 clusters included); does nothing if the index exists.
//   node scripts/create-vector-index.js       (needs MONGODB_URI pointing at Atlas)
// Then set VECTOR_SEARCH=atlas on the API and the worker. Building the index takes a minute or two.
import '../utils/loadEnv.js'; // must stay the first import
import mongoose from 'mongoose';
import connectDB from '../DB/connection.js';
import ListingEmbedding from '../Model/ListingEmbeddingModel.js';
import { EMBEDDING_DIMENSIONS } from '../services/ai/embeddings.js';
import { VECTOR_INDEX } from '../services/ai/listingIndex.js';

await connectDB();
await ListingEmbedding.createCollection().catch(() => { }); // search indexes need the collection to exist
const collection = ListingEmbedding.collection;

const existing = await collection.listSearchIndexes(VECTOR_INDEX).toArray();
if (existing.length)
{
    console.log(`Index ${VECTOR_INDEX} already exists (status: ${existing[0].status}).`);
}
else
{
    await collection.createSearchIndex({
        name: VECTOR_INDEX,
        type: 'vectorSearch',
        definition: {
            fields: [
                { type: 'vector', path: 'vector', numDimensions: EMBEDDING_DIMENSIONS, similarity: 'cosine' },
                // Fields a search may pre-filter on (see toFilter in services/ai/listingIndex.js)
                ...['category', 'type', 'governorate', 'city', 'price', 'bedrooms'].map((path) => ({ type: 'filter', path })),
            ],
        },
    });
    console.log(`Index ${VECTOR_INDEX} requested on ${collection.collectionName}; Atlas builds it in the background.`);
}
await mongoose.disconnect();
