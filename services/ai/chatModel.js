import { GEMINI_MODEL } from '../../modules/chatBot/geminiClient.js';

// The chat model for background AI jobs (listing review): Gemini when GEMINI_API_KEY is set,
// otherwise null and the job falls back to its rules. Loaded lazily, like the embedder.
let modelPromise = null;
let override;

export const getChatModel = async () =>
{
    if (override !== undefined) return override;
    if (!process.env.GEMINI_API_KEY) return null;
    modelPromise ??= import('@langchain/google-genai')
        .then(({ ChatGoogleGenerativeAI }) => new ChatGoogleGenerativeAI({ model: GEMINI_MODEL, apiKey: process.env.GEMINI_API_KEY, temperature: 0, maxRetries: 2 }))
        .catch((error) =>
        {
            modelPromise = null;
            throw error;
        });
    return modelPromise;
};

/** Tests only: a model to use instead of Gemini (null: none; undefined: back to normal). */
export const setChatModelForTests = (model) => { override = model; };
