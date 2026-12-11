import { describe, it, expect } from 'vitest';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { createTools } from '../modules/agent/tools.js';

// Gemini's function declarations accept only part of JSON Schema: a tool whose schema uses
// exclusiveMinimum (zod .positive()/.gt()) or exclusiveMaximum makes every model call fail with 400.
const UNSUPPORTED = ['exclusiveMinimum', 'exclusiveMaximum', 'patternProperties', '$ref'];

const keysOf = (node, found = new Set()) =>
{
    if (node && typeof node === 'object')
    {
        for (const [key, value] of Object.entries(node))
        {
            found.add(key);
            keysOf(value, found);
        }
    }
    return found;
};

describe('agent tool schemas', () =>
{
    it('use only JSON Schema keywords Gemini accepts', () =>
    {
        for (const tool of createTools({ retriever: null }))
        {
            const keys = keysOf(toJsonSchema(tool.schema));
            for (const keyword of UNSUPPORTED) expect(keys.has(keyword), `${tool.name} uses ${keyword}`).toBe(false);
        }
    });
});
