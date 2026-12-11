import crypto from 'node:crypto';
import { z } from 'zod';
import Property from '../../Model/PropertyModel.js';
import logger from '../../utils/logger.js';
import { getChatModel } from './chatModel.js';

// AI pre-moderation of listings waiting for review. Two layers, both advice for the admin:
//   1. rules: cheap, deterministic checks (price far from comparable listings, contact details in
//      the text, a duplicate, no photos, missing student-housing details)
//   2. a language model with structured output: does the text match the fields, any scam signals
//      or inappropriate content?
// The worse verdict wins. Without a model the rules still run. Admins always decide.

const PUBLIC = { isApproved: true, isActive: true };
const MIN_COMPARABLES = 5;
const PRICE_LOW = 0.25; // under a quarter of the median for comparable listings
const PRICE_HIGH = 4; // over four times the median

const SEVERITY_RANK = { info: 0, check: 1, reject: 2 };
const VERDICT_OF = ['ok', 'check', 'reject_suggested'];

// Egyptian mobile numbers (Western or Arabic-Indic digits, with or without separators), links, emails
const toWesternDigits = (text) => text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
const PHONE = /(?:\+?20|0)\s?1[0125](?:[\s-]?\d){8}/;
const LINK = /(?:https?:\/\/|www\.)\S+|\b\S+\.(?:com|net|org|eg|me|ly)\b/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

const median = (sorted) => (sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);

/** The median price of public listings like this one: same category and type in the governorate, else same category. */
const comparablePrice = async (p) =>
{
    const base = { ...PUBLIC, category: p.category, _id: { $ne: p._id }, 'location.governorate': p.location?.governorate };
    for (const filter of [{ ...base, type: p.type }, base])
    {
        const prices = (await Property.find(filter).select('price').limit(500).lean()).map((x) => x.price).sort((a, b) => a - b);
        if (prices.length >= MIN_COMPARABLES) return { median: median(prices), count: prices.length };
    }
    return null;
};

export const ruleIssues = async (p) =>
{
    const issues = [];
    const text = toWesternDigits(`${p.title ?? ''}\n${p.description ?? ''}`);

    const comparable = await comparablePrice(p);
    if (comparable && p.price < comparable.median * PRICE_LOW)
        issues.push({ code: 'price_too_low', severity: 'check', message: `السعر ${p.price} أقل كثيراً من متوسط ${Math.round(comparable.median)} لعقارات مشابهة (${comparable.count}). قد يكون خطأ في الإدخال أو عرضاً وهمياً.` });
    if (comparable && p.price > comparable.median * PRICE_HIGH)
        issues.push({ code: 'price_too_high', severity: 'check', message: `السعر ${p.price} أعلى كثيراً من متوسط ${Math.round(comparable.median)} لعقارات مشابهة (${comparable.count}). ربما أضيف صفر زائد.` });

    if (PHONE.test(text) || LINK.test(text) || EMAIL.test(text))
        issues.push({ code: 'contact_in_text', severity: 'check', message: 'العنوان أو الوصف فيه رقم تليفون أو رابط أو بريد. وسائل التواصل مكانها خانات التواصل.' });

    if (!p.images?.length)
        issues.push({ code: 'no_images', severity: 'check', message: 'الإعلان بدون صور.' });

    if ((p.description ?? '').trim().length < 40)
        issues.push({ code: 'short_description', severity: 'info', message: 'الوصف قصير جداً ولا يكفي لفهم العقار.' });

    if (p.category === 'student' && !p.studentHousingDetails?.isEnabled)
        issues.push({ code: 'student_details_missing', severity: 'check', message: 'إعلان سكن طلاب بدون تفاصيل السكن (نوع الغرفة، عدد الطلاب، السياسة).' });

    const duplicate = await Property.exists({ _id: { $ne: p._id }, owner: p.owner, title: p.title });
    if (duplicate)
        issues.push({ code: 'duplicate', severity: 'check', message: 'نفس المالك عنده إعلان آخر بنفس العنوان.' });

    return issues;
};

const ModelReview = z.object({
    verdict: z.enum(['ok', 'check', 'reject_suggested']).describe('ok: nothing wrong; check: an admin should look at something; reject_suggested: clear scam, spam or inappropriate content'),
    summary: z.string().describe('One short sentence in Arabic for the admin'),
    issues: z.array(z.object({
        code: z.enum(['inconsistent', 'scam_signals', 'inappropriate', 'unclear', 'other']),
        severity: z.enum(['info', 'check', 'reject']),
        message: z.string().describe('In Arabic, specific to this listing'),
    })).max(5),
});

const PROMPT = `You review real-estate listings on Saknly, an Egyptian property site, before an admin approves them.
Report only real problems:
- inconsistent: the title or description contradicts the fields (type, category, rooms, area, city), e.g. a "villa" with 1 room and 40 m²
- scam_signals: asks for money or a deposit before viewing, unrealistic promises, pressure to pay outside the site
- inappropriate: offensive, discriminatory or unrelated content
- unclear: the text does not say what is offered
Normal Egyptian Arabic, short descriptions and ordinary prices are fine. Prefer verdict "ok" when unsure.
Write the summary and messages in Arabic.`;

const listingForModel = (p) => JSON.stringify({
    title: p.title,
    description: p.description,
    category: p.category,
    type: p.type,
    price: p.price,
    area: p.area,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    city: p.location?.city,
    governorate: p.location?.governorate,
    studentHousing: p.category === 'student' ? p.studentHousingDetails : undefined,
});

export const modelReview = async (p) =>
{
    const model = await getChatModel();
    if (!model) return null;
    const structured = model.withStructuredOutput(ModelReview, { name: 'listing_review' });
    return structured.invoke([
        { role: 'system', content: PROMPT },
        { role: 'user', content: listingForModel(p) },
    ]);
};

const textHashOf = (p) => crypto.createHash('sha256').update(listingForModel(p)).digest('hex');

/**
 * Reviews a listing that waits for approval and stores the result on it (aiReview). Skips listings
 * that are not pending, and ones already reviewed with the same content. A model failure leaves
 * the rules' result, marked as such: the review never blocks the queue.
 */
export const reviewListing = async (propertyId) =>
{
    const p = await Property.findById(propertyId).select('+aiReview').lean();
    if (!p) return { status: 'missing' };
    if (p.status !== 'pending') return { status: 'skipped', reason: 'not pending' };
    const textHash = textHashOf(p);
    if (p.aiReview?.textHash === textHash) return { status: 'unchanged' };

    const issues = await ruleIssues(p);
    let summary = null;
    let modelName = 'rules';
    let modelRank = 0;
    try
    {
        const fromModel = await modelReview(p);
        if (fromModel)
        {
            issues.push(...fromModel.issues);
            summary = fromModel.summary;
            modelName = (await getChatModel())?.model ?? 'model';
            modelRank = VERDICT_OF.indexOf(fromModel.verdict);
        }
    }
    catch (error)
    {
        logger.warn(`AI review of listing ${propertyId} fell back to rules: ${error.message}`);
        modelName = 'rules (model failed)';
    }

    const worst = Math.max(modelRank, ...issues.map((i) => SEVERITY_RANK[i.severity] ?? 0));
    const verdict = VERDICT_OF[worst];
    const aiReview = {
        verdict,
        summary: summary ?? (issues.length ? issues.map((i) => i.message).join(' ') : 'لا توجد ملاحظات.'),
        issues,
        model: modelName,
        textHash,
        reviewedAt: new Date(),
    };
    await Property.updateOne({ _id: p._id }, { $set: { aiReview } });
    return { status: 'reviewed', verdict };
};
