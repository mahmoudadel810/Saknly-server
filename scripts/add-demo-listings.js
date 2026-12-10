// Adds the demo listings in scripts/data/demo-listings-2026-12.js to a database WITHOUT touching
// existing data (utils/seed.js only seeds an empty database, and its --reset wipes everything).
//
//   node scripts/add-demo-listings.js            dry run: validates every listing, reports what would change
//   node scripts/add-demo-listings.js --apply    inserts the owners and listings that are not there yet
//   node scripts/add-demo-listings.js --remove   deletes this batch's demo owners and their listings
//
// Idempotent: a listing whose owner already has one with the same title is skipped, so --apply can
// be re-run. Listings are owned by fictional demo accounts on saknly.example.com (a reserved domain
// that never receives mail); their passwords are random and never printed, so nobody can sign in
// as them. Photos are Unsplash (free licence) with publicIds under saknly-demo-<batch>/, so deleting
// a demo listing never deletes a real Cloudinary upload.
// Needs MONGODB_URI (and DB_NAME); run scripts/index-listings.js afterwards for semantic search.
import '../utils/loadEnv.js'; // must stay the first import
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import connectDB from '../DB/connection.js';
import Property from '../Model/PropertyModel.js';
import User from '../Model/UserModel.js';
import ListingEmbedding from '../Model/ListingEmbeddingModel.js';
import { hashFunction } from '../utils/passwordHashing.js';
import { BATCH, EMAIL_DOMAIN, owners, listings } from './data/demo-listings-2026-12.js';

const mode = process.argv.includes('--remove') ? 'remove' : process.argv.includes('--apply') ? 'apply' : 'dry-run';

// Unsplash photos by property type (the seeder's checked sets, utils/seed.js), rotated so
// listings of the same type don't all open on the same picture
const UNSPLASH = (photo) => `https://images.unsplash.com/${photo}?auto=format&fit=crop&w=1600&q=80`;
const PHOTOS = {
    'شقة': ['photo-1704640728496-bb1756181fda', 'photo-1560185127-6ed189bf02f4', 'photo-1732044790214-2930623d3edc',
        'photo-1560184897-67f4a3f9a7fa', 'photo-1560448075-57d0285fc59b', 'photo-1630699144641-72fa7a6b8aa1',
        'photo-1704641116242-7d74a85b207d', 'photo-1630699034151-f6f726975c0a', 'photo-1630699293784-9f977570255a',
        'photo-1617341623760-1919df79274c', 'photo-1664813953897-ada06817c48c', 'photo-1784492003162-8897437fec4b'],
    'فيلا': ['photo-1782939355849-4a748ada9c84', 'photo-1782939355736-fc6ed5c24b88', 'photo-1782939355626-8df602c595fb',
        'photo-1613490493576-7fde63acd811'],
    'دوبلكس': ['photo-1766603636700-e9d80473f40f', 'photo-1690731987727-ab5daed3620b', 'photo-1631510390389-c1e4fb20ff31',
        'photo-1613490493576-7fde63acd811', 'photo-1666585958641-4f70887372a1', 'photo-1630699375019-c334927264df'],
    'محل': ['photo-1782971638979-980f65112527', 'photo-1790049687819-9dd37662276e', 'photo-1641159930908-e9eb9ccdc002',
        'photo-1734539724637-1f325ce24116', 'photo-1678528854861-7a05ff744221', 'photo-1748731268804-061cffd76797'],
    'استوديو': ['photo-1702014859878-5d4743176d28', 'photo-1702014862053-946a122b920d', 'photo-1702014859908-d48b9b844240'],
    student: ['photo-1652882860938-f90aa298e644', 'photo-1638454668466-e8dbd5462f20', 'photo-1630699376167-3870469e7598',
        'photo-1614715661635-abb0547c125c', 'photo-1530334580314-1e7a340426a0', 'photo-1674162406360-df5ec5eb97e4'],
};

const imagesFor = (listing, index) =>
{
    const pool = listing.category === 'student' && listing.type !== 'استوديو' ? PHOTOS.student : PHOTOS[listing.type];
    return [0, 1, 2].map((i) => ({
        publicId: `saknly-demo-${BATCH}/listing-${index + 1}-${i + 1}`,
        url: UNSPLASH(pool[(index + i) % pool.length]),
        alt: listing.title,
        isMain: i === 0,
    }));
};

const ownerEmail = (key) => `${owners[key].handle}@${EMAIL_DOMAIN}`;

const ownerDoc = (key) =>
{
    const o = owners[key];
    return {
        userName: o.handle, firstName: o.firstName, lastName: o.lastName, email: ownerEmail(key),
        // Random and never shown: the account exists to own listings, nobody signs in as it
        password: hashFunction({ payload: `${crypto.randomBytes(24).toString('base64url')}Aa1!` }),
        phone: o.phone, address: o.address, role: 'user', isConfirmed: true, status: 'active', provider: 'local',
    };
};

const listingDoc = (listing, index, ownerId) =>
{
    const { owner: key, ...fields } = listing;
    const o = owners[key];
    return {
        ...fields,
        owner: ownerId,
        contactInfo: { name: `${o.firstName} ${o.lastName}`, phone: o.phone, email: ownerEmail(key), whatsapp: o.phone },
        images: imagesFor(listing, index),
        status: 'available',
        isApproved: true,
        isActive: true,
        approvedAt: new Date(),
        views: 20 + ((index * 37) % 400),
    };
};

const describeTarget = () =>
{
    const uri = process.env.MONGODB_URI ?? '';
    return `${uri.replace(/\/\/[^@]*@/, '//***@').replace(/\?.*$/, '')} (db ${process.env.DB_NAME ?? 'from URI'})`;
};

await connectDB();
console.log(`Target: ${describeTarget()}`);
console.log(`Batch ${BATCH}: ${listings.length} listings, ${Object.keys(owners).length} owners. Mode: ${mode}\n`);

if (mode === 'remove')
{
    const demoOwners = await User.find({ email: { $in: Object.keys(owners).map(ownerEmail) } }).select('_id').lean();
    const ids = demoOwners.map((u) => u._id);
    const props = await Property.find({ owner: { $in: ids } }).distinct('_id');
    await ListingEmbedding.deleteMany({ property: { $in: props } });
    const { deletedCount: listingsDeleted } = await Property.deleteMany({ owner: { $in: ids } });
    const { deletedCount: ownersDeleted } = await User.deleteMany({ _id: { $in: ids } });
    console.log(`Removed ${listingsDeleted} listings and ${ownersDeleted} demo owners.`);
    await mongoose.disconnect();
    process.exit(0);
}

// Validate everything first: nothing is written if any listing is invalid
const placeholderOwner = new mongoose.Types.ObjectId();
const problems = [];
for (const [i, listing] of listings.entries())
{
    try
    {
        await new Property(listingDoc(listing, i, placeholderOwner)).validate();
    }
    catch (error)
    {
        problems.push(`#${i + 1} ${listing.title}: ${error.message}`);
    }
}
if (problems.length)
{
    console.error(`Invalid listings, nothing written:\n${problems.join('\n')}`);
    process.exit(1);
}

const existingOwners = new Map((await User.find({ email: { $in: Object.keys(owners).map(ownerEmail) } }).select('_id email').lean())
    .map((u) => [u.email, u._id]));
const existingTitles = new Set((await Property.find({ owner: { $in: [...existingOwners.values()] } }).select('owner title').lean())
    .map((p) => `${p.owner}|${p.title}`));

const plan = listings.map((listing, i) =>
{
    const ownerId = existingOwners.get(ownerEmail(listing.owner));
    return { listing, i, skip: ownerId && existingTitles.has(`${ownerId}|${listing.title}`) };
});
const toInsert = plan.filter((p) => !p.skip);

const tally = {};
for (const { listing } of toInsert)
{
    const g = listing.location.governorate;
    tally[g] ??= { sale: 0, rent: 0, student: 0 };
    tally[g][listing.category] += 1;
}
console.log('All listings valid.');
console.log(`Owners to create: ${Object.keys(owners).filter((k) => !existingOwners.has(ownerEmail(k))).length}`);
console.log(`Listings to insert: ${toInsert.length} (already present: ${plan.length - toInsert.length})`);
console.table(tally);
const total = await Property.countDocuments();
const publicCount = await Property.countDocuments({ isApproved: true, isActive: true });
console.log(`Database now: ${total} listings (${publicCount} public). After: ${total + toInsert.length} (${publicCount + toInsert.length} public).`);

if (mode === 'dry-run')
{
    console.log('\nDry run: nothing written. Re-run with --apply to insert.');
    await mongoose.disconnect();
    process.exit(0);
}

for (const key of Object.keys(owners))
{
    if (!existingOwners.has(ownerEmail(key))) existingOwners.set(ownerEmail(key), (await User.create(ownerDoc(key)))._id);
}
let inserted = 0;
for (const { listing, i } of toInsert)
{
    // create (not insertMany): the pre-save hooks set the slug and the governorate
    await Property.create(listingDoc(listing, i, existingOwners.get(ownerEmail(listing.owner))));
    inserted += 1;
}
console.log(`\nInserted ${inserted} listings.`);
await mongoose.disconnect();
