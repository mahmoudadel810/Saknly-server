import mongoose from 'mongoose';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import { buildSaknlyAgent } from '../../modules/agent/agent.js';
import { createRetriever } from '../../modules/agent/retriever.js';
import { setAgentForTests } from '../../modules/agent/runtime.js';
import { scriptedModel } from './scriptedModel.js';

// The real agent around a scripted model, with the real MongoDB checkpointer on the test database.
// Checkpoints are not Mongoose collections, so setup.js doesn't wipe them: use a new thread per test.

let checkpointer;
let threadSeq = 0;

export const newThread = () => `thread-${Date.now()}-${(threadSeq += 1)}`;

export const setupAgentCheckpointer = async () =>
{
    checkpointer = new MongoDBSaver({
        client: mongoose.connection.getClient(),
        dbName: mongoose.connection.db.databaseName,
        checkpointCollectionName: 'agent_checkpoints',
        checkpointWritesCollectionName: 'agent_checkpoint_writes',
    });
    await checkpointer.setup?.();
};

/** Installs an agent driven by `script` (see scriptedModel.js) and returns its model. */
export const useScript = (script, options = {}) =>
{
    const model = scriptedModel(script, options);
    // options.fallback: a script for the fallback model, tried when `script` keeps failing
    const fallbackModel = options.fallback ? scriptedModel(options.fallback, options) : undefined;
    setAgentForTests(buildSaknlyAgent({ model, fallbackModel, checkpointer, retriever: createRetriever(), summarize: false }));
    return model;
};

/** Parses a text/event-stream body into [{ event, data }]. */
export const parseSSE = (body) =>
    body.split('\n\n').filter((block) => block.trim() && !block.startsWith(':')).map((block) =>
    {
        const event = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        return { event, data: data ? JSON.parse(data) : null };
    });
