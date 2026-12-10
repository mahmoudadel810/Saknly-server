import mongoose from 'mongoose';
import { GOVERNORATES, PROPERTY_TYPES } from './PropertyModel.js';

// A search a user asked to be alerted about: structured filters, and optionally a description
// ("quiet, near the university") matched by meaning against each newly published listing.
const savedSearchSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    query: { type: String, trim: true, maxlength: 200 },
    // The query's embedding (RETRIEVAL_QUERY), kept to compare with each new listing's vector
    queryVector: { type: [Number], select: false },
    filters: {
        category: { type: String, enum: ['sale', 'rent', 'student'] },
        type: { type: String, enum: Object.values(PROPERTY_TYPES) },
        governorate: { type: String, enum: GOVERNORATES },
        city: String,
        minPrice: { type: Number, min: 0 },
        maxPrice: { type: Number, min: 0 },
        minBedrooms: { type: Number, min: 0, max: 10 },
    },
    active: { type: Boolean, default: true },
    // Listings already sent for this search (newest last, capped): one email per listing
    notified: { type: [mongoose.Schema.Types.ObjectId], default: [], select: false },
    lastNotifiedAt: Date,
}, { timestamps: true });

savedSearchSchema.index({ active: 1, 'filters.category': 1, 'filters.governorate': 1 });

export const MAX_SAVED_SEARCHES = 10;
export const MAX_NOTIFIED = 200;

export default mongoose.models.SavedSearch || mongoose.model('SavedSearch', savedSearchSchema);
