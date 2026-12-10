import { knowledgeBase } from './knowledge.js';

// Retrieval over the knowledge base (the R in RAG). Semantic when an embedder is available:
// documents are embedded once per process (a dozen short entries) and ranked by cosine similarity.
// Without one, or if embedding fails, a keyword score keeps the tool working.

const cosine = (a, b) =>
{
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

const words = (text) => text.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);

const keywordScore = (query, doc) =>
{
    const docWords = new Set(words(`${doc.title} ${doc.text}`));
    const queryWords = words(query);
    return queryWords.length ? queryWords.filter((w) => docWords.has(w)).length / queryWords.length : 0;
};

export const createRetriever = ({ embedder = null, documents = knowledgeBase } = {}) =>
{
    let indexed = null; // Promise<{ doc, vector }[]>

    const index = () =>
    {
        indexed ??= (async () =>
        {
            const docs = documents();
            const vectors = await embedder.embedDocuments(docs.map((d) => `${d.title}\n${d.text}`));
            return docs.map((doc, i) => ({ doc, vector: vectors[i] }));
        })().catch((error) =>
        {
            indexed = null; // try again next time
            throw error;
        });
        return indexed;
    };

    /** The `k` most relevant entries, best first, each with its score and how it was found. */
    const retrieve = async (query, k = 3) =>
    {
        if (embedder)
        {
            try
            {
                const [entries, queryVector] = await Promise.all([index(), embedder.embedQuery(query)]);
                return entries
                    .map(({ doc, vector }) => ({ doc, score: cosine(queryVector, vector), method: 'semantic' }))
                    .sort((a, b) => b.score - a.score)
                    .slice(0, k);
            }
            catch
            {
                // fall through to keywords
            }
        }
        return documents()
            .map((doc) => ({ doc, score: keywordScore(query, doc), method: 'keyword' }))
            .filter((r) => r.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, k);
    };

    return { retrieve };
};
