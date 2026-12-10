import SavedSearch from '../../Model/SavedSearchModel.js';
import { asyncHandler, AppError } from '../../middelWares/errorMiddleware.js';
import { createSavedSearch, SavedSearchError } from '../../services/ai/savedSearchAlerts.js';

// The signed-in user's saved searches (alerts by email when a matching listing is published)

export const listSavedSearches = asyncHandler(async (req, res) =>
{
    const data = await SavedSearch.find({ user: req.user._id }).sort({ createdAt: -1 }).lean();
    res.status(200).json({ success: true, count: data.length, data });
});

export const addSavedSearch = asyncHandler(async (req, res, next) =>
{
    try
    {
        const data = await createSavedSearch(req.user._id, req.body);
        res.status(201).json({ success: true, data, message: 'Saved search created' });
    }
    catch (error)
    {
        if (error instanceof SavedSearchError) return next(new AppError(error.message, error.status));
        throw error;
    }
});

export const setSavedSearchActive = asyncHandler(async (req, res, next) =>
{
    const data = await SavedSearch.findOneAndUpdate(
        { _id: req.params.id, user: req.user._id },
        { $set: { active: req.body.active } },
        { returnDocument: 'after' },
    ).lean();
    if (!data) return next(new AppError('Saved search not found', 404));
    res.status(200).json({ success: true, data });
});

export const deleteSavedSearch = asyncHandler(async (req, res, next) =>
{
    const { deletedCount } = await SavedSearch.deleteOne({ _id: req.params.id, user: req.user._id });
    if (!deletedCount) return next(new AppError('Saved search not found', 404));
    res.status(200).json({ success: true, message: 'Saved search deleted' });
});
