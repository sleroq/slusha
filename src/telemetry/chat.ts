import type { Message, ToolCall } from '@earendil-works/pi-ai';
import { GenerationTask, ToolTask, hook } from '@earendil-works/pi-durable';
import { CODEMODE_TOOL_NAME, type CodemodeToolDetails } from '@earendil-works/pi-durable/codemode';
import type { TelemetrySpan } from '@earendil-works/pi-telemetry';

type ChatMessage = {
    role: 'user' | 'assistant' | 'tool';
    content: string;
    tool_call_id?: string;
    tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
};

function toolInput({ name, arguments: { code } }: ToolCall) {
    return name === CODEMODE_TOOL_NAME && typeof code === 'string' ? { code } : {};
}

// This is the privacy-filtered model transcript, not the raw Telegram event log.
function chatMessage(message: Message): ChatMessage | undefined {
    if (message.role === 'system') return undefined;
    if (message.role === 'toolResult' && (message.toolName !== 'history' || message.isError))
        return undefined;
    const content =
        typeof message.content === 'string'
            ? message.content
            : message.content
                  .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                  .join('\n');
    if (message.role === 'assistant') {
        const calls = message.content.filter((block) => block.type === 'toolCall');
        if (calls.length) {
            return {
                role: 'assistant',
                content,
                tool_calls: calls.map((call) => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(toolInput(call)) },
                })),
            };
        }
    }
    if (!content) return undefined;
    if (message.role === 'toolResult') {
        return { role: 'tool', content, tool_call_id: message.toolCallId };
    }
    return { role: message.role, content };
}

export const chatTraceHook = hook(GenerationTask, {
    beforeRequest({ messages }, _api, { telemetry }) {
        const input = messages.flatMap((message) => chatMessage(message) ?? []);
        telemetry.setAttributes({ 'langfuse.observation.input': JSON.stringify(input) });
    },
    afterResponse(message, _api, { telemetry }) {
        const output = chatMessage(message);
        if (output) {
            telemetry.setAttributes({ 'langfuse.observation.output': JSON.stringify([output]) });
        }
    },
});

export const codemodeTraceHook = hook(ToolTask, {
    afterTool(call, result, _api, { telemetry }) {
        if (call.name !== CODEMODE_TOOL_NAME) return;
        // SAFETY: The registered codemode tool only writes CodemodeToolDetails; the harness may omit them.
        const details = result.details as CodemodeToolDetails | undefined;
        // A script can return arbitrary tool data. Export only its execution summary.
        telemetry.setAttributes({
            'langfuse.observation.type': 'tool',
            'langfuse.observation.input': JSON.stringify(toolInput(call)),
            'langfuse.observation.output': JSON.stringify({
                toolCallId: call.id,
                status: result.isError ? 'error' : 'ok',
                calls: (details?.calls ?? []).map(({ id, name, status }) => ({ id, name, status })),
            }),
        });
    },
});

export function traceDeliveredReplies(
    telemetry: TelemetrySpan | undefined,
    texts: readonly string[],
) {
    if (!telemetry || !texts.length) return;
    telemetry.setAttributes({
        'slusha.telegram.delivered': texts.join('\n\n'),
    });
}
