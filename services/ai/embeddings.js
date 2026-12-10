// Text embeddings for retrieval: Gemini gemini-embedding-001 at 768 dimensions (a recommended
// truncation size: a quarter of the storage of 3072 for a small loss in quality).
// Documents and queries use different task types; the model embeds them for retrieval that way.
// Loaded lazily so the rest of the API doesn't pay for the client at start-up.

export const EMBEDDING_MODEL = 'gemini-embedding-001';
export const EMBEDDING_DIMENSIONS = 768;

let embedderPromise = null;
let override;

/** { embedDocuments(texts) => vectors, embedQuery(text) => vector, model }, or null without a key. */
export const getEmbedder = async () =>
{
    if (override !== undefined) return override;
    if (!process.env.GEMINI_API_KEY) return null;
    embedderPromise ??= import('@langchain/google-genai').then(({ GoogleGenerativeAIEmbeddings }) =>
    {
        const make = (taskType) => new GoogleGenerativeAIEmbeddings({
            apiKey: process.env.GEMINI_API_KEY,
            model: EMBEDDING_MODEL,
            taskType,
            outputDimensionality: EMBEDDING_DIMENSIONS,
        });
        const documents = make('RETRIEVAL_DOCUMENT');
        const queries = make('RETRIEVAL_QUERY');
        return {
            model: EMBEDDING_MODEL,
            embedDocuments: (texts) => documents.embedDocuments(texts),
            embedQuery: (text) => queries.embedQuery(text),
        };
    }).catch((error) =>
    {
        embedderPromise = null;
        throw error;
    });
    return embedderPromise;
};

/** Tests only: an embedder to use instead of Gemini (null: none; undefined: back to normal). */
export const setEmbedderForTests = (embedder) => { override = embedder; };

export const cosineSimilarity = (a, b) =>
{
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
};
