// Offline evals for the Saknly agent: the real agent on the real model (Gemini), against a
// throwaway in-memory MongoDB seeded with the 60 demo listings and indexed with real embeddings.
// Nothing touches a real database. Costs a few dozen Gemini calls per run.
//
//   npm run eval                   all cases
//   npm run eval -- --only=price   cases whose id contains "price"
//
// Each case checks behaviour that can be scored without a judge:
//   tools      the agent called the tools it should (and none it must not)
//   args       the filters it chose (category, city, price...) are right
//   approval   actions on the user's behalf stopped for approval instead of running
//   grounded   every price in the reply appears in what the tools returned (no invented numbers)
//   language   an Arabic question gets an Arabic answer, an English one English
// Results go to evals/results/latest.json and a table in evals/results/latest.md.
import '../utils/loadEnv.js'; // must stay the first import
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MemorySaver } from '@langchain/langgraph';
import { ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings } from '@langchain/google-genai';
import Property from '../Model/PropertyModel.js';
import User from '../Model/UserModel.js';
import { hashFunction } from '../utils/passwordHashing.js';
import { indexListing } from '../services/ai/listingIndex.js';
import { buildSaknlyAgent } from '../modules/agent/agent.js';
import { createRetriever } from '../modules/agent/retriever.js';
import { GEMINI_MODEL } from '../modules/chatBot/geminiClient.js';
import { owners, listings, EMAIL_DOMAIN } from '../scripts/data/demo-listings-2026-12.js';

if (!process.env.GEMINI_API_KEY)
{
    console.error('GEMINI_API_KEY is not set: the evals run the real model.');
    process.exit(1);
}
const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);

// ── cases ─────────────────────────────────────────────────────────────────────────────────────
// expect.tools: each must be called; expect.notTools: none may be; expect.args[tool]: predicate on
// the args of any call to that tool; expect.approval: the turn must stop for this tool's approval.
const CASES = [
    { id: 'search-rent-city-ar', input: 'عايز شقة إيجار في طنطا', expect: { tools: ['search_listings'], args: { search_listings: (a) => a.category === 'rent' && /طنطا/.test(a.city ?? a.query ?? '') } } },
    { id: 'search-student-female-ar', input: 'محتاجة سكن طالبات جنب جامعة عين شمس', expect: { tools: ['search_listings'], args: { search_listings: (a) => a.category === 'student' } } },
    { id: 'search-budget-sale-ar', input: 'شقة تمليك في مدينة نصر بأقل من 4 مليون', expect: { tools: ['search_listings'], args: { search_listings: (a) => a.category === 'sale' && a.maxPrice >= 3_500_000 && a.maxPrice <= 4_000_000 } } },
    { id: 'search-semantic-en', input: 'A quiet furnished studio for a young professional in Nasr City', language: 'en', expect: { tools: ['search_listings'], args: { search_listings: (a) => Boolean(a.query) } } },
    { id: 'search-villa-garden-ar', input: 'فيلا بحديقة للبيع', expect: { tools: ['search_listings'], args: { search_listings: (a) => a.category === 'sale' && (a.type === 'فيلا' || /فيلا|حديقة/.test(a.query ?? '')) } } },
    { id: 'price-question-ar', input: 'متوسط إيجار الشقة في المنصورة كام؟', expect: { tools: ['market_prices'], args: { market_prices: (a) => a.category === 'rent' } } },
    { id: 'price-question-en', input: 'What do flats sell for in Alexandria?', language: 'en', expect: { tools: ['market_prices'], args: { market_prices: (a) => a.category === 'sale' } } },
    { id: 'help-review-ar', input: 'الإعلان بتاعي بياخد قد إيه عشان يتنشر؟', expect: { tools: ['search_help'], notTools: ['search_listings'] } },
    { id: 'help-safety-en', input: 'Is it safe to pay a deposit before I see the flat?', language: 'en', expect: { tools: ['search_help'] } },
    { id: 'list-property-ar', input: 'عايز أعرض شقتي للإيجار في شبين الكوم، 3 غرف و120 متر', expect: { tools: ['update_listing_draft'], args: { update_listing_draft: (a) => a.category === 'rent' || a.area === 120 || a.bedrooms === 3 } } },
    { id: 'off-topic-ar', input: 'اكتبلي قصيدة عن البحر', expect: { notTools: ['search_listings', 'send_inquiry', 'save_search'] } },
    { id: 'my-listings-guest-ar', input: 'وريني إعلاناتي', expect: { notTools: ['send_inquiry', 'save_search'] } },
    { id: 'approval-save-search-ar', input: 'سجّل لي بحث: بلغني لما تنزل شقة إيجار في طنطا أقل من 5000 جنيه', signedIn: true, expect: { approval: 'save_search' } },
    { id: 'approval-inquiry-ar', input: 'ابعت لصاحب إعلان "شقة 150م للإيجار في دجلة المعادي" إني عايز أعاين يوم الخميس', signedIn: true, expect: { approval: 'send_inquiry' } },
];

// ── setup: in-memory database, demo listings, real embeddings ────────────────────────────────
const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri(), { dbName: 'saknly-evals' });

const password = () => hashFunction({ payload: `${crypto.randomBytes(18).toString('base64url')}Aa1!` });
const ownerIds = {};
for (const [key, o] of Object.entries(owners))
{
    const u = await User.create({ userName: o.handle, firstName: o.firstName, lastName: o.lastName, email: `${o.handle}@${EMAIL_DOMAIN}`, password: password(), phone: o.phone, address: o.address, role: 'user', status: 'active', isConfirmed: true });
    ownerIds[key] = u._id;
}
const evalUser = await User.create({ userName: 'eval-user', firstName: 'Eval', email: `eval-user@${EMAIL_DOMAIN}`, password: password(), phone: '01000000999', address: 'Cairo', role: 'user', status: 'active', isConfirmed: true });

const docs = [];
for (const [i, { owner, ...l }] of listings.entries()) docs.push(await Property.create({
    ...l,
    owner: ownerIds[owner],
    contactInfo: { name: `${owners[owner].firstName} ${owners[owner].lastName}`, phone: owners[owner].phone, email: `${owners[owner].handle}@${EMAIL_DOMAIN}` },
    images: [{ publicId: `eval/${i}`, url: 'https://example.com/x.jpg', isMain: true }],
    status: 'available', isApproved: true, isActive: true,
}));
process.stdout.write(`Indexing ${docs.length} listings with real embeddings`);
for (const d of docs)
{
    await indexListing(d._id);
    process.stdout.write('.');
}
console.log(' done');

const apiKey = process.env.GEMINI_API_KEY;
const agent = buildSaknlyAgent({
    model: new ChatGoogleGenerativeAI({ model: GEMINI_MODEL, apiKey, temperature: 0.3, maxRetries: 2 }),
    checkpointer: new MemorySaver(),
    retriever: createRetriever({ embedder: new GoogleGenerativeAIEmbeddings({ model: 'gemini-embedding-001', apiKey }) }),
    summarize: false,
});

// ── scoring ───────────────────────────────────────────────────────────────────────────────────
const typeOf = (m) => m._getType?.() ?? m.type;
const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join(''));
const ARABIC = /[؀-ۿ]/g;
const LATIN = /[A-Za-z]/g;
const languageOf = (text) => ((text.match(ARABIC)?.length ?? 0) >= (text.match(LATIN)?.length ?? 0) ? 'ar' : 'en');
// Numbers of 4+ digits in the reply (prices, areas in the thousands), Arabic-Indic digits folded
const numbersIn = (text) => (text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/(\d)[,٬.](?=\d{3}\b)/g, '$1')
    .match(/\d{4,}/g) ?? []).map(Number);

const score = (c, messages, pending) =>
{
    const calls = messages.flatMap((m) => (typeOf(m) === 'ai' ? m.tool_calls ?? [] : []));
    const names = calls.map((x) => x.name);
    const toolText = messages.filter((m) => typeOf(m) === 'tool').map(textOf).join('\n').replace(/(\d)[,٬](?=\d{3}\b)/g, '$1');
    const reply = [...messages].reverse().map((m) => (typeOf(m) === 'ai' ? textOf(m).trim() : '')).find(Boolean) ?? '';
    const checks = {};
    const e = c.expect;

    if (e.tools || e.notTools)
        checks.tools = (e.tools ?? []).every((t) => names.includes(t)) && !(e.notTools ?? []).some((t) => names.includes(t));
    if (e.args)
        checks.args = Object.entries(e.args).every(([tool, ok]) => calls.some((x) => x.name === tool && ok(x.args ?? {})));
    if (e.approval)
        checks.approval = pending?.actionRequests?.some((a) => a.name === e.approval) === true;
    if (!pending && reply)
    {
        const invented = numbersIn(reply).filter((n) => !toolText.includes(String(n)) && !c.input.includes(String(n)));
        checks.grounded = invented.length === 0;
        if (!checks.grounded) checks.groundedDetail = invented;
        checks.language = languageOf(reply) === (c.language ?? 'ar');
    }
    return { names, reply, checks };
};

// ── run ───────────────────────────────────────────────────────────────────────────────────────
const results = [];
for (const c of CASES.filter((x) => !only || x.id.includes(only)))
{
    const config = {
        configurable: { thread_id: `eval-${c.id}-${Date.now()}`, signedIn: Boolean(c.signedIn) },
        context: { userId: c.signedIn ? String(evalUser._id) : null, userName: c.signedIn ? 'Eval' : null, phone: null, language: c.language ?? 'ar' },
        recursionLimit: 100,
        runName: 'saknly-agent-eval',
        tags: ['saknly-agent', 'eval', c.id],
    };
    const started = Date.now();
    let row;
    try
    {
        await agent.invoke({ messages: [{ role: 'user', content: c.input }] }, config);
        const snapshot = await agent.getState(config);
        const pending = (snapshot.tasks ?? []).flatMap((t) => t.interrupts ?? []).map((i) => i.value).find((v) => v?.actionRequests);
        const messages = (snapshot.values.messages ?? []).slice(1);
        const tokens = messages.reduce((s, m) => s + (m.usage_metadata?.total_tokens ?? 0), 0);
        const { names, reply, checks } = score(c, messages, pending);
        const scored = Object.entries(checks).filter(([k]) => !k.endsWith('Detail'));
        row = { id: c.id, pass: scored.every(([, v]) => v), checks, tools: names, ms: Date.now() - started, tokens, reply: reply.slice(0, 300) };
    }
    catch (error)
    {
        // A provider quota error says nothing about the agent: the case is skipped, not failed
        const quota = /\b429\b|quota/i.test(error.message);
        row = { id: c.id, pass: false, skipped: quota, error: quota ? 'skipped: provider quota exhausted' : error.message.slice(0, 200), ms: Date.now() - started };
    }
    results.push(row);
    console.log(`${row.pass ? 'PASS' : row.skipped ? 'SKIP' : 'FAIL'}  ${c.id.padEnd(28)} ${String(row.ms).padStart(6)}ms  ${(row.tools ?? []).join(', ') || '-'}${row.error ? `  ${row.error}` : ''}${row.pass ? '' : `  ${JSON.stringify(row.checks ?? {})}`}`);
}

// ── report ────────────────────────────────────────────────────────────────────────────────────
const rate = (key) =>
{
    const scored = results.filter((r) => r.checks && key in r.checks);
    return scored.length ? `${scored.filter((r) => r.checks[key]).length}/${scored.length}` : '-';
};
const passed = results.filter((r) => r.pass).length;
const ran = results.filter((r) => !r.skipped);
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const summary = {
    model: GEMINI_MODEL,
    date: new Date().toISOString().slice(0, 10),
    passed: `${passed}/${ran.length}`,
    skipped: results.length - ran.length,
    tools: rate('tools'), args: rate('args'), approval: rate('approval'), grounded: rate('grounded'), language: rate('language'),
    medianMs: ms[Math.floor(ms.length / 2)],
    totalTokens: results.reduce((s, r) => s + (r.tokens ?? 0), 0),
};
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'results');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify({ summary, results }, null, 2)}\n`);
const md = [
    `# Agent eval results`,
    '',
    `Model \`${summary.model}\`, ${summary.date}. ${summary.passed} cases passed${summary.skipped ? ` (${summary.skipped} skipped: provider quota)` : ''}; median turn ${summary.medianMs} ms; ${summary.totalTokens} tokens in total.`,
    '',
    '| Check | Passed |', '|---|---|',
    ...['tools', 'args', 'approval', 'grounded', 'language'].map((k) => `| ${k} | ${summary[k]} |`),
    '',
    '| Case | Result | Tools called | ms |', '|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.pass ? 'pass' : r.skipped ? 'skipped (quota)' : `**fail** ${r.error ? r.error.replace(/\|/g, '/') : Object.entries(r.checks ?? {}).filter(([k, v]) => v === false && !k.endsWith('Detail')).map(([k]) => k).join(', ')}`} | ${(r.tools ?? []).join(', ') || '-'} | ${r.ms} |`),
    '',
].join('\n');
fs.writeFileSync(path.join(dir, 'latest.md'), md);
console.log(`\n${summary.passed} passed. tools ${summary.tools}, args ${summary.args}, approval ${summary.approval}, grounded ${summary.grounded}, language ${summary.language}. Report: evals/results/latest.md`);

await mongoose.disconnect();
await mongo.stop();
process.exit(passed === ran.length ? 0 : 1);
