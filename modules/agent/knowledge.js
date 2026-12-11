// What the agent may say about Saknly itself: how things work, the rules, where to find things.
// Each entry is bilingual so a question in either language retrieves it. Listing data is never
// here: it comes from the database through the tools.
const contact = () =>
    [process.env.SAKNLY_CONTACT_PHONE && `Phone/WhatsApp: ${process.env.SAKNLY_CONTACT_PHONE}`,
        process.env.SAKNLY_CONTACT_EMAIL && `Email: ${process.env.SAKNLY_CONTACT_EMAIL}`]
        .filter(Boolean).join(' · ') || 'Use the "Contact us" form in the app or on the website.';

export const knowledgeBase = () => [
    {
        id: 'publish-review',
        title: 'Publishing and review / نشر الإعلان والمراجعة',
        text: `Every new listing waits for review by the Saknly team before it is public. The owner sees it under "My properties" as "Under review", then "Published" or "Not published". Any edit by the owner sends the listing back to review.
كل إعلان جديد ينتظر مراجعة فريق سكنلي قبل ظهوره للجميع. يظهر للمالك في «عقاراتي» بحالة «قيد المراجعة» ثم «منشور» أو «غير منشور». أي تعديل من المالك يعيد الإعلان إلى المراجعة.`,
    },
    {
        id: 'how-to-list',
        title: 'How to list a property / كيف أضيف عقارًا',
        text: `Sign in, then "List your property". Needed: listing kind (sale, rent or student housing), property type, title, description, price, area, bedrooms (none for a shop), bathrooms, governorate and city, and a contact name and phone. Photos are required (at least one). The assistant can collect the details in a conversation and prepare the form; the owner adds photos and publishes.
سجّل الدخول ثم «أضف عقارك». المطلوب: نوع الإعلان (بيع أو إيجار أو سكن طلاب)، نوع العقار، العنوان، الوصف، السعر، المساحة، عدد الغرف (لا غرف للمحل)، الحمامات، المحافظة والمدينة، واسم ورقم للتواصل. الصور مطلوبة (صورة واحدة على الأقل). يستطيع المساعد جمع البيانات بالمحادثة وتجهيز النموذج، ثم يضيف المالك الصور وينشر.`,
    },
    {
        id: 'photos',
        title: 'Photos / الصور',
        text: `Up to 8 photos, 4 MB in total. The app shrinks each photo on the phone and saves it as JPEG, so iPhone HEIC photos work. A star on a photo makes it the cover.
حتى 8 صور بحجم إجمالي 4 ميجابايت. يصغّر التطبيق كل صورة على الهاتف ويحفظها JPEG، فتعمل صور الآيفون HEIC. النجمة على الصورة تجعلها الغلاف.`,
    },
    {
        id: 'edit-delete',
        title: 'Editing and deleting a listing / تعديل الإعلان وحذفه',
        text: `Open the listing from "My properties" and tap "Edit" or "Delete property". Editing sends it back to review. Deleting is permanent and removes its photos and comments.
افتح الإعلان من «عقاراتي» واختر «تعديل» أو «حذف العقار». التعديل يعيده للمراجعة، والحذف نهائي ويحذف الصور والتعليقات.`,
    },
    {
        id: 'kinds',
        title: 'Sale, rent and student housing / البيع والإيجار وسكن الطلاب',
        text: `Sale listings can be cash, installments, or both; with installments they show a down payment and a period in years, and the listing page has a monthly installment calculator. Rent listings have a lease length in months and an optional deposit. Student housing adds room type (private, shared, dormitory), students per room (1 to 4), who it is for (male, female, anyone), and nearby universities.
البيع: كاش أو تقسيط أو الاثنان؛ مع التقسيط يظهر المقدم ومدة التقسيط بالسنوات، وفي صفحة العقار حاسبة للقسط الشهري. الإيجار: مدة العقد بالشهور وتأمين اختياري. سكن الطلاب: نوع الغرفة (خاصة، مشتركة، سكن جماعي)، عدد الطلاب في الغرفة (1 إلى 4)، الفئة (طلاب، طالبات، الكل)، والجامعات القريبة.`,
    },
    {
        id: 'contact-owner',
        title: 'Contacting an owner / التواصل مع المالك',
        text: `On a listing page: Call, WhatsApp, or "Send an inquiry" (the owner receives it by email). Signed-in users can also comment on a listing.
من صفحة العقار: اتصال، أو واتساب، أو «أرسل استفسارًا» ويصل للمالك بالبريد. ويمكن للمستخدم المسجّل التعليق على الإعلان.`,
    },
    {
        id: 'wishlist',
        title: 'Wishlist / المفضلة',
        text: `The heart on a listing saves it to the Wishlist (signed-in users). The same wishlist shows on the website and in the app.
القلب على الإعلان يحفظه في المفضلة (للمستخدم المسجّل)، ونفس القائمة تظهر في الموقع والتطبيق.`,
    },
    {
        id: 'account',
        title: 'Account, sign-in and deletion / الحساب وتسجيل الدخول والحذف',
        text: `Sign up with email (a confirmation email follows) or continue with Google. A forgotten password is reset with a code sent by email. The account can be deleted from Account > "Delete account": that deletes the user's listings, comments and wishlist too.
التسجيل بالبريد (يصل بريد تأكيد) أو المتابعة بحساب Google. كلمة المرور المنسية تُستعاد برمز يصل بالبريد. يمكن حذف الحساب من «حسابي» ثم «حذف الحساب»، ويحذف ذلك الإعلانات والتعليقات والمفضلة أيضًا.`,
    },
    {
        id: 'pricing-tips',
        title: 'Pricing a listing / تسعير الإعلان',
        text: `The assistant can show the price range of similar published listings (same kind, type and area) to help set a fair price. Mark the price as negotiable if it is. Prices are in Egyptian pounds; rent and student prices are per month.
يستطيع المساعد عرض نطاق أسعار الإعلانات المنشورة المشابهة (نفس النوع والمنطقة) للمساعدة في تسعير عادل. حدّد «قابل للتفاوض» إن كان كذلك. الأسعار بالجنيه المصري، والإيجار وسكن الطلاب شهريًا.`,
    },
    {
        id: 'safety',
        title: 'Safety tips / نصائح الأمان',
        text: `See the property in person before paying anything, never send a deposit to someone you haven't met, and check the ownership documents for a sale. Report a suspicious listing through "Contact us".
عاين العقار بنفسك قبل دفع أي مبلغ، ولا ترسل عربونًا لشخص لم تقابله، وتحقق من أوراق الملكية في البيع. أبلغ عن أي إعلان مريب من «تواصل معنا».`,
    },
    {
        id: 'agencies',
        title: 'Agencies / الوكالات',
        text: `Featured real-estate agencies appear on the home page; an agency page lists its published listings.
تظهر الوكالات العقارية المميزة في الصفحة الرئيسية، وصفحة كل وكالة تعرض إعلاناتها المنشورة.`,
    },
    {
        id: 'contact-saknly',
        title: 'Contacting Saknly / التواصل مع سكنلي',
        text: `${contact()} — or the "Contact us" form. / أو نموذج «تواصل معنا».`,
    },
];
