import { z } from 'zod';
import {
    AMENITIES, CITIES_BY_GOVERNORATE, GOVERNORATES, MAX_PRICE, MIN_AREA, PROPERTY_TYPES,
} from '../../Model/PropertyModel.js';

// The listing the agent builds in conversation. It lives in the agent's state (saved with the
// thread), every field is checked against the same rules as the form, and it is only ever shown
// to the user as a draft: the user adds photos and publishes it from the app's form.

const TYPES = Object.values(PROPERTY_TYPES);
const SHOP = PROPERTY_TYPES.SHOP;

/** The fields update_listing_draft accepts; all optional, so the agent sends what it just learned. */
export const draftFields = z.object({
    category: z.enum(['sale', 'rent', 'student']).describe('sale, rent, or student housing'),
    type: z.enum(TYPES).describe(`Property type, one of: ${TYPES.join(', ')}`),
    title: z.string().min(5).max(70).describe('A short listing title (5-70 characters), in Arabic unless the user writes English'),
    description: z.string().min(10).max(400).describe('The listing description (10-400 characters)'),
    price: z.number().positive().max(MAX_PRICE).describe('EGP; per month for rent and student housing'),
    area: z.number().min(MIN_AREA).max(5000).describe('Square metres'),
    bedrooms: z.number().int().min(0).max(10),
    bathrooms: z.number().int().min(1).max(10),
    floor: z.number().int().min(0).max(100),
    governorate: z.enum(GOVERNORATES).describe('Arabic governorate name, as in the list'),
    city: z.string().describe('Arabic city name from that governorate\'s list'),
    district: z.string().max(50),
    address: z.string().max(300),
    amenities: z.array(z.enum(AMENITIES)).describe(`Any of: ${AMENITIES.join(', ')}`),
    isNegotiable: z.boolean(),
    paymentMethod: z.enum(['cash', 'installment', 'cashOrInstallment']).describe('Sale only'),
    downPayment: z.number().min(0).max(MAX_PRICE).describe('Sale with installments: EGP'),
    installmentPeriodInYears: z.number().int().min(1).max(30).describe('Sale with installments'),
    leaseDuration: z.number().int().min(1).max(120).describe('Rent and student: months'),
    deposit: z.number().min(0).max(MAX_PRICE).describe('Rent and student: EGP'),
    roomType: z.enum(['private', 'shared', 'dormitory']).describe('Student housing'),
    studentsPerRoom: z.number().int().min(1).max(4).describe('Student housing'),
    genderPolicy: z.enum(['male', 'female', 'mixed']).describe('Student housing: who it is for'),
    contactName: z.string().min(3).max(25),
    contactPhone: z.string().regex(/^0\d{9,10}$/).describe('Egyptian number starting with 0'),
}).partial();

/** What the form needs before it can be published, for this draft's kind and type. */
export const missingFields = (draft) =>
{
    const required = ['category', 'type', 'title', 'description', 'price', 'area', 'bathrooms', 'governorate', 'city', 'contactName', 'contactPhone'];
    if (draft.type !== SHOP) required.push('bedrooms');
    if (draft.category === 'rent' || draft.category === 'student') required.push('leaseDuration');
    if (draft.category === 'student') required.push('roomType', 'studentsPerRoom', 'genderPolicy');
    if (draft.category === 'sale' && draft.paymentMethod && draft.paymentMethod !== 'cash')
        required.push('downPayment', 'installmentPeriodInYears');
    return required.filter((key) => draft[key] === undefined || draft[key] === '');
};

/**
 * The draft with `changes` applied, and the problems found: a city outside its governorate,
 * a down payment above the price, student housing for a shop. Invalid values are left out of
 * the draft and reported, so the agent asks again.
 */
export const mergeDraft = (draft, changes) =>
{
    const next = { ...draft };
    const problems = [];
    for (const [key, value] of Object.entries(changes))
    {
        if (value === undefined) continue;
        next[key] = value;
    }
    if (next.city && next.governorate && !CITIES_BY_GOVERNORATE[next.governorate]?.includes(next.city))
    {
        problems.push(`city: "${next.city}" is not in ${next.governorate}. Cities there: ${CITIES_BY_GOVERNORATE[next.governorate].join('، ')}`);
        delete next.city;
    }
    if (next.city && !next.governorate)
    {
        const governorate = GOVERNORATES.find((g) => CITIES_BY_GOVERNORATE[g].includes(next.city));
        if (governorate) next.governorate = governorate;
        else
        {
            problems.push(`city: "${next.city}" is not a city Saknly lists`);
            delete next.city;
        }
    }
    if (next.type === SHOP)
    {
        next.bedrooms = 0;
        if (next.category === 'student')
        {
            problems.push('category: a shop cannot be student housing');
            delete next.category;
        }
    }
    if (next.downPayment !== undefined && next.price !== undefined && next.downPayment >= next.price)
    {
        problems.push('downPayment: must be less than the price');
        delete next.downPayment;
    }
    return { draft: next, problems, missing: missingFields(next) };
};
