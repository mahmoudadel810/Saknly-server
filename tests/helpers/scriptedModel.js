import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';

// A chat model that plays a script instead of calling Gemini, so agent tests are deterministic and
// free. Each step is an AIMessage-like object, or a function of the messages the model was shown
// (to answer from earlier turns or tool results). Every call is recorded in `calls`.
//
//   const model = scriptedModel([
//       toolCall('search_listings', { category: 'rent' }),
//       (messages) => reply(`found ${lastToolText(messages)}`),
//   ]);

let callSeq = 0;

export const toolCall = (name, args = {}) =>
    ({ content: '', tool_calls: [{ id: `call_${(callSeq += 1)}`, name, args, type: 'tool_call' }] });

export const reply = (content) => ({ content });

export const textOf = (message) =>
    typeof message.content === 'string' ? message.content : (message.content ?? []).map((p) => p.text ?? '').join('');

/** The text of the most recent tool result the model was shown. */
export const lastToolText = (messages) =>
    textOf([...messages].reverse().find((m) => (m._getType?.() ?? m.type) === 'tool') ?? { content: '' });

class ScriptedChatModel extends BaseChatModel
{
    constructor(script)
    {
        super({});
        this.script = [...script];
        this.calls = [];
    }

    _llmType() { return 'scripted'; }

    bindTools() { return this; }

    async _generate(messages)
    {
        this.calls.push(messages);
        const step = this.script.shift();
        if (!step) throw new Error(`Scripted model has no step left for call ${this.calls.length}`);
        const message = new AIMessage(typeof step === 'function' ? step(messages) : step);
        return { generations: [{ text: textOf(message), message }] };
    }
}

export const scriptedModel = (script) => new ScriptedChatModel(script);
