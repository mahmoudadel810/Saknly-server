import { describe, it, expect } from 'vitest';
import { HumanMessage, AIMessage, ToolMessage } from '@langchain/core/messages';
import { replyLanguage } from '../modules/agent/agent.js';

// The reply language follows the user's latest message, decided in code (the model drifts to Arabic
// after Arabic tool results when left to choose).
describe('replyLanguage', () =>
{
    it('follows the latest user message, not the tool results or earlier turns', () =>
    {
        expect(replyLanguage([new HumanMessage('A quiet furnished studio in Nasr City')])).toBe('en');
        expect(replyLanguage([new HumanMessage('عايز شقة إيجار في طنطا')])).toBe('ar');
        expect(replyLanguage([
            new HumanMessage('شقة في طنطا'),
            new AIMessage('لقيت شقتين'),
            new HumanMessage('Which one is cheaper?'),
            new AIMessage({ content: '', tool_calls: [{ id: '1', name: 'search_listings', args: {} }] }),
            new ToolMessage({ content: 'شقة 120م للإيجار في طنطا | 4500 جنيه', tool_call_id: '1' }),
        ])).toBe('en');
    });

    it('treats mixed text by its main script, and defaults to Arabic', () =>
    {
        expect(replyLanguage([new HumanMessage('عايز studio في المعادي')])).toBe('ar');
        expect(replyLanguage([new HumanMessage('3500')])).toBe('ar');
        expect(replyLanguage([])).toBe('ar');
    });
});
