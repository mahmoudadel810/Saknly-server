import os from 'node:os';
import { processPublicListing } from '../services/ai/pipeline.js';
import { reviewListing } from '../services/ai/listingReview.js';
import { PermanentJobError } from '../services/queue/consumer.js';
import logger from '../utils/logger.js';

// Consumes ai.listings: listing.index (search index, then saved-search alerts) and listing.review
// (AI pre-moderation). Each reads the listing's current state and is idempotent, so a
// redelivered or out-of-order job converges on the right index entry without a duplicate guard.
// A model error is thrown: the consumer retries with backoff, then dead-letters.
export const handleAiJob = async (payload, { queue }) =>
{
    const propertyId = payload.data?.propertyId;
    if (!/^[0-9a-f]{24}$/i.test(propertyId ?? '')) throw new PermanentJobError('AI job without a valid propertyId');

    switch (payload.type)
    {
        case 'listing.index': {
            const { status, alerts } = await processPublicListing(propertyId);
            logger.info(`[${queue}] ${os.hostname()} listing ${propertyId}: ${status}, ${alerts ?? 0} alerts`);
            return;
        }
        case 'listing.review': {
            const { status, verdict } = await reviewListing(propertyId);
            logger.info(`[${queue}] ${os.hostname()} review ${propertyId}: ${status}${verdict ? ` (${verdict})` : ''}`);
            return;
        }
        default:
            throw new PermanentJobError(`unknown AI job ${payload.type}`);
    }
};
