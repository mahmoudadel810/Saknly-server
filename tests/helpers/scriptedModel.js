import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { ChatGenerationChunk } from '@langchain/core/outputs';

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

// Streams like a real provider: text arrives word by word, tool calls as one tool-call chunk.
class StreamingScriptedChatModel extends ScriptedChatModel
{
    // Like real integrations, report each chunk to the run manager: that is what LangGraph's
    // "messages" stream mode listens to.
    async *_streamResponseChunks(messages, _options, runManager)
    {
        const { generations: [{ message }] } = await this._generate(messages);
        if (message.tool_calls?.length)
        {
            yield new ChatGenerationChunk({
                text: '',
                message: new AIMessageChunk({
                    content: '',
                    tool_call_chunks: message.tool_calls.map((call, index) =>
                        ({ id: call.id, name: call.name, args: JSON.stringify(call.args), index, type: 'tool_call_chunk' })),
                }),
            });
            return;
        }
        for (const word of textOf(message).split(/(?<= )/))
        {
            const chunk = new ChatGenerationChunk({ text: word, message: new AIMessageChunk({ content: word }) });
            yield chunk;
            await runManager?.handleLLMNewToken(word, undefined, undefined, undefined, undefined, { chunk });
        }
    }
}

export const scriptedModel = (script, { stream = false } = {}) =>
    (stream ? new StreamingScriptedChatModel(script) : new ScriptedChatModel(script));
