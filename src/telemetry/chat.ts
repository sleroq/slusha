import {
    getSystemMessageText,
    renderSystemMessageUpdate,
    type ImageContent,
    type Message,
    type TextContent,
    type ThinkingContent,
    type ToolCall,
} from '@earendil-works/pi-ai';
import { GenerationTask, ToolTask, hook } from '@earendil-works/pi-durable';
import { CODEMODE_TOOL_NAME, type CodemodeToolDetails } from '@earendil-works/pi-durable/codemode';
import type { TelemetrySpan } from '@earendil-works/pi-telemetry';
import { suppressedSpan } from './index';

function toolInput({ name, arguments: { code } }: ToolCall) {
    return name === CODEMODE_TOOL_NAME && typeof code === 'string' ? { code } : {};
}

function chatContent(blocks: string | (TextContent | ImageContent | ThinkingContent)[]) {
    if (typeof blocks === 'string') return blocks;
    if (blocks.length === 0) return '';
    if (blocks.length === 1 && blocks[0]?.type === 'text') return blocks[0].text;
    return blocks.map((block) => {
        switch (block.type) {
            case 'text':
                return { type: 'text', text: block.text };
            case 'image':
                if (block.mimeType.startsWith('audio/'))
                    return { type: 'text', text: '[Voice note]' };
                return {
                    type: 'image_url',
                    image_url: { url: `data:${block.mimeType};base64,${block.data}` },
                };
            case 'thinking':
                return { type: 'thinking', thinking: block.thinking, redacted: block.redacted };
        }
    });
}

// Serialize the Pi transcript before provider-specific conversion, not the raw Telegram events.
function chatMessage(message: Message, index: number) {
    switch (message.role) {
        case 'system':
            return {
                role: message.role,
                content:
                    index === 0
                        ? getSystemMessageText(message)
                        : renderSystemMessageUpdate(message),
                tools_added: message.toolsAdded,
                tools_removed: message.toolsRemoved,
            };
        case 'user':
            return { role: message.role, content: chatContent(message.content) };
        case 'assistant': {
            const calls = message.content.filter((block) => block.type === 'toolCall');
            return {
                role: message.role,
                content: chatContent(message.content.filter((block) => block.type !== 'toolCall')),
                tool_calls: calls.length
                    ? calls.map((call) => ({
                          id: call.id,
                          type: 'function',
                          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                          namespace: call.namespace,
                          arguments_error: call.argumentsError,
                      }))
                    : undefined,
            };
        }
        case 'toolResult':
            return {
                role: 'tool',
                content: chatContent(message.content),
                tool_call_id: message.toolCallId,
                name: message.toolName,
                is_error: message.isError,
            };
    }
}

export const chatTraceHook = hook(GenerationTask, {
    beforeRequest({ messages }, _api, { telemetry }) {
        if (telemetry === suppressedSpan) return;
        const input = messages.map(chatMessage);
        telemetry.setAttributes({ 'langfuse.observation.input': JSON.stringify(input) });
    },
    afterResponse(message, _api, { telemetry }) {
        if (telemetry === suppressedSpan) return;
        telemetry.setAttributes({
            'langfuse.observation.output': JSON.stringify([chatMessage(message, 0)]),
        });
    },
});

// Keep the formatted script text, not image payloads or unprinted inner-tool results.
function scriptOutputPreview(content: readonly (TextContent | ImageContent)[]): string {
    const text = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
    const limit = 40_000;
    if (text.length <= limit) return text;
    // Keep the tail too: codemode puts script errors after the printed output.
    return `${text.slice(0, limit / 2)}\n[... output truncated ...]\n${text.slice(-limit / 2)}`;
}

export const codemodeTraceHook = hook(ToolTask, {
    afterTool(call, result, _api, { telemetry }) {
        if (telemetry === suppressedSpan || call.name !== CODEMODE_TOOL_NAME) return;
        // SAFETY: The registered codemode tool only writes CodemodeToolDetails; the harness may omit them.
        const details = result.details as CodemodeToolDetails | undefined;
        telemetry.setAttributes({
            'langfuse.observation.type': 'tool',
            'langfuse.observation.input': JSON.stringify(toolInput(call)),
            'langfuse.observation.output': JSON.stringify({
                toolCallId: call.id,
                status: result.isError ? 'error' : 'ok',
                calls: (details?.calls ?? []).map(({ id, name, status }) => ({ id, name, status })),
                output: scriptOutputPreview(result.output ?? []),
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
