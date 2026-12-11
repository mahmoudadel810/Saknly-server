import { publish } from '../queue/publisher.js';
import { EXCHANGES } from '../queue/topology.js';
import logger from '../../utils/logger.js';
import { indexListing, removeListing } from './listingIndex.js';
import { reviewListing } from './listingReview.js';
import { alertSavedSearches } from './savedSearchAlerts.js';

/** What a listing that became public goes through: the search index, then saved-search alerts. */
export const processPublicListing = async (propertyId) =>
{
    const result = await indexListing(propertyId);
    const alerts = await alertSavedSearches(propertyId);
    return { ...result, alerts: alerts.sent };
};

// Entry points the API calls when a listing changes. Slow AI work (embedding calls a model) goes
// to the ai.listings queue for the worker; when the queue is off or the publish fails it runs
// inline, like the email and media jobs. Never throws: search indexing must not fail a request.

/** A listing became public or changed while public: (re)embed it for semantic search. */
export const requestListingIndex = async (propertyId) =>
{
    const id = String(propertyId);
    if (await publish(EXCHANGES.ai, 'listing.index', { propertyId: id })) return 'queued';
    try
    {
        await processPublicListing(id);
        return 'inline';
    }
    catch (error)
    {
        logger.warn(`Indexing listing ${id} for search failed: ${error.message}`);
        return 'failed';
    }
};

/** Listings stopped being public (edited back to review, denied, deleted): out of search now. */
export const dropFromListingIndex = async (propertyIds) =>
{
    try
    {
        await removeListing([].concat(propertyIds).map(String));
    }
    catch (error)
    {
        logger.warn(`Removing listings from search failed: ${error.message}`);
    }
};

/**
 * A listing was submitted or edited into review: AI pre-moderation for the admin. Inline (queue off)
 * it runs after the response, since a model call takes seconds; it is advice, so losing one is fine.
 */
export const requestListingReview = async (propertyId) =>
{
    const id = String(propertyId);
    if (await publish(EXCHANGES.ai, 'listing.review', { propertyId: id })) return 'queued';
    reviewListing(id).catch((error) => logger.warn(`AI review of listing ${id} failed: ${error.message}`));
    return 'inline';
};
