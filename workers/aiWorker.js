import os from 'node:os';
import { indexListing } from '../services/ai/listingIndex.js';
import { PermanentJobError } from '../services/queue/consumer.js';
import logger from '../utils/logger.js';

// Consumes ai.listings. Indexing reads the listing's current state and is idempotent, so a
// redelivered or out-of-order job converges on the right index entry without a duplicate guard.
// A model error is thrown: the consumer retries with backoff, then dead-letters.
export const handleAiJob = async (payload, { queue }) =>
{
    const propertyId = payload.data?.propertyId;
    if (!/^[0-9a-f]{24}$/i.test(propertyId ?? '')) throw new PermanentJobError('AI job without a valid propertyId');

    switch (payload.type)
    {
        case 'listing.index': {
            const { status } = await indexListing(propertyId);
            logger.info(`[${queue}] ${os.hostname()} listing ${propertyId}: ${status}`);
            return;
        }
        default:
            throw new PermanentJobError(`unknown AI job ${payload.type}`);
    }
};
