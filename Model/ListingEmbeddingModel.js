import mongoose from "mongoose";

// The vector index of published listings (the store the RAG search reads). One document per
// published listing; a listing that is unpublished, denied or deleted has none.
// The fields a search can filter on are copied here because Atlas Vector Search can only
// pre-filter on fields of the indexed document. Kept apart from Property so listing reads never
// carry a 768-number vector.
const listingEmbeddingSchema = new mongoose.Schema({
    property: { type: mongoose.Schema.Types.ObjectId, ref: 'Property', required: true },
    vector: { type: [Number], required: true },
    // Hash of the embedded text: an edit that doesn't change it is not re-embedded
    textHash: { type: String, required: true },
    model: { type: String, required: true },
    category: String,
    type: String,
    governorate: String,
    city: String,
    price: Number,
    bedrooms: Number,
}, { timestamps: true });

listingEmbeddingSchema.index({ property: 1 }, { unique: true });
listingEmbeddingSchema.index({ category: 1, governorate: 1, price: 1 });

export default mongoose.models.ListingEmbedding || mongoose.model("ListingEmbedding", listingEmbeddingSchema);
