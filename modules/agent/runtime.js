import mongoose from 'mongoose';
import { GEMINI_FALLBACK_MODEL, GEMINI_MODEL } from '../chatBot/geminiClient.js';
import { createRetriever } from './retriever.js';

// The production agent, built once per server instance on first use: Gemini for the model and the
// embeddings, MongoDB for the conversation threads (kept 7 days after their last message).
// Loaded lazily so the rest of the API doesn't pay for LangChain at start-up.
let agentPromise = null;
let override = null;

export class AgentUnavailableError extends Error {}

export const getAgent = async () =>
{
    if (override) return override;
    if (!process.env.GEMINI_API_KEY) throw new AgentUnavailableError('GEMINI_API_KEY is not set');
    agentPromise ??= (async () =>
    {
        const [{ ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings }, { MongoDBSaver }, { buildSaknlyAgent }] = await Promise.all([
            import('@langchain/google-genai'),
            import('@langchain/langgraph-checkpoint-mongodb'),
            import('./agent.js'),
        ]);
        const apiKey = process.env.GEMINI_API_KEY;
        const checkpointer = new MongoDBSaver({
            client: mongoose.connection.getClient(),
            dbName: mongoose.connection.db?.databaseName,
            checkpointCollectionName: 'agent_checkpoints',
            checkpointWritesCollectionName: 'agent_checkpoint_writes',
            ttl: 7 * 24 * 60 * 60,
        });
        await checkpointer.setup();
        return buildSaknlyAgent({
            model: new ChatGoogleGenerativeAI({ model: GEMINI_MODEL, apiKey, temperature: 0.3, maxRetries: 0 }),
            fallbackModel: GEMINI_FALLBACK_MODEL === 'none' || GEMINI_FALLBACK_MODEL === GEMINI_MODEL
                ? undefined
                : new ChatGoogleGenerativeAI({ model: GEMINI_FALLBACK_MODEL, apiKey, temperature: 0.3, maxRetries: 0 }),
            checkpointer,
            retriever: createRetriever({ embedder: new GoogleGenerativeAIEmbeddings({ model: 'gemini-embedding-001', apiKey }) }),
        });
    })().catch((error) =>
    {
        agentPromise = null;
        throw error;
    });
    return agentPromise;
};

/** Tests only: run the routes against an agent built with a scripted model. */
export const setAgentForTests = (agent) => { override = agent; };
