import { clientUrl, escapeHtml } from './helpers.js';

const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export const savedSearchMatchEmail = ({ name, searchName, propertyId, title, price, category, city, governorate }) =>
{
    const url = `${clientUrl()}/properties/${encodeURIComponent(propertyId)}`;
    const priceText = `${NUMBER.format(Number(price) || 0)} ج.م${category === 'sale' ? '' : ' / شهر'}`;
    const place = [city, governorate].filter(Boolean).join('، ');
    return {
        subject: `عقار جديد يطابق بحثك "${String(searchName ?? '').slice(0, 60)}" - سكنلي`,
        message: `
            <div dir="rtl" lang="ar" style="font-family: Tahoma, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #17201F;">
              <h2 style="color: #0E5E57; margin: 0 0 12px;">عقار جديد يطابق بحثك</h2>
              <p style="margin: 0 0 16px;">أهلاً ${escapeHtml(name || '')}، نُشر على سكنلي عقار يطابق بحثك المحفوظ <strong>${escapeHtml(searchName)}</strong>:</p>
              <div style="border: 1px solid #DDE2E1; border-radius: 12px; padding: 16px; margin-bottom: 16px;">
                <p style="margin: 0 0 6px; font-size: 17px;"><strong>${escapeHtml(title)}</strong></p>
                <p style="margin: 0 0 6px; color: #0E5E57; font-weight: bold;">${escapeHtml(priceText)}</p>
                <p style="margin: 0; color: #4A5654;">${escapeHtml(place)}</p>
              </div>
              <a href="${escapeHtml(url)}" style="display: inline-block; background: #0E5E57; color: #fff; text-decoration: none; padding: 10px 20px; border-radius: 10px;">شوف العقار</a>
              <p style="margin-top: 24px; font-size: 12px; color: #66706E;">وصلك هذا البريد لأنك حفظت هذا البحث على سكنلي. تقدر توقف التنبيهات من صفحة حسابك أو تطلب من المساعد يحذفه.</p>
            </div>
          `,
    };
};
