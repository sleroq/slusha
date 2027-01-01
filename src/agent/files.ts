import { defineTool, type ConversationId, type ToolRegistration } from '@earendil-works/pi-durable';
import { bool, int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AgentActions, AgentKey } from './index';

const filename = str({
    minLength: 1,
    maxLength: 100,
    description: 'Simple filename without a directory.',
});
const saved = obj({ path: str(), bytes: int() });
const destination = { targetRef: opt(str()), dm: opt(bool()) };

export function fileTools(actions: AgentActions, resolveKey: (id: ConversationId) => AgentKey) {
    const { importFile, renderSvg, sendFile } = actions;
    const tools: ToolRegistration[] = [];

    if (importFile)
        tools.push(
            defineTool({
                name: 'import_file',
                description:
                    'Save a visible Telegram document or photo (up to 20 MiB) from targetRef, e.g. m42, as a new /files/filename in the chat sandbox. Returns path and byte count.',
                parameters: obj({ targetRef: str({ maxLength: 18 }), filename }),
                structuredOutputSchema: saved,
                replay: 'unsafe',
                async execute(args, api, context) {
                    return {
                        structuredOutput: await importFile(
                            resolveKey(api.conversationId),
                            args,
                            context.abortSignal,
                        ),
                    };
                },
            }),
        );
    if (renderSvg)
        tools.push(
            defineTool({
                name: 'render_svg',
                description:
                    'Render inline svg or a source filename in /files to a new PNG filename there. Supply one source. Use standalone UTF-8 <svg> with viewBox, no images, scripts, filters or external resources. Max 256 KiB. Size is the longest edge in pixels (default 1280). Does not send.',
                parameters: obj({
                    svg: opt(str()),
                    source: opt(filename),
                    filename,
                    size: opt(int({ minimum: 16, maximum: 1536 })),
                }),
                structuredOutputSchema: saved,
                replay: 'unsafe',
                async execute(args, api, context) {
                    if (!/\.png$/i.test(args.filename)) throw new Error('Output must end in .png');
                    return {
                        structuredOutput: await renderSvg(
                            resolveKey(api.conversationId),
                            args,
                            context.abortSignal,
                        ),
                    };
                },
            }),
        );

    if (!sendFile) return tools;
    tools.push(
        defineTool({
            name: 'send_file',
            description:
                'Deliver a UTF-8 text file (.txt, .md, .csv, .tsv, .json, .html, .ics, .xml) as a Telegram document. Supply content inline, or omit it to send /files/filename when shell is enabled (also supports .pdf, .png, .jpg, .jpeg). Same destination and targetRef as send_reply; set dm for a requested private group answer. Never send secrets.',
            parameters: obj({ filename, content: opt(str({ minLength: 1 })), ...destination }),
            replay: 'unsafe',
            async execute(args, api, context) {
                const workspace = args.content === undefined;
                if (
                    workspace &&
                    !(await api.agent(context)).callable.some((tool) => tool.name === 'shell')
                )
                    throw new Error('Shell is disabled; supply inline content');
                if (
                    !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.(txt|md|csv|tsv|json|html|ics|xml)$/iu.test(
                        args.filename,
                    ) &&
                    !(workspace && /\.(pdf|png|jpe?g)$/i.test(args.filename))
                )
                    throw new Error('Invalid text filename or extension');
                const result = await sendFile(
                    resolveKey(api.conversationId),
                    args,
                    context.telemetry,
                    context.abortSignal,
                );
                return { output: [{ type: 'text', text: result ?? 'Sent file' }] };
            },
        }),
    );

    tools.push(
        defineTool({
            name: 'send_image',
            description:
                'Send a Telegram photo. Supply exactly one: url (a public HTTPS link directly to an image, fetched by Telegram, not a webpage) or filename (PNG or JPEG in /files, up to 10 MiB, requires shell). Optional plain text caption. Same targetRef and dm as send_file.',
            parameters: obj({
                filename: opt(filename),
                url: opt(str({ minLength: 1 })),
                caption: opt(str({ maxLength: 1024 })),
                ...destination,
            }),
            replay: 'unsafe',
            async execute({ filename, url, ...args }, api, context) {
                if ((filename === undefined) === (url === undefined))
                    throw new Error('Provide exactly one of filename or url');
                if (
                    filename !== undefined &&
                    !(await api.agent(context)).callable.some((tool) => tool.name === 'shell')
                )
                    throw new Error('Shell is disabled; supply an image URL');
                const source = url === undefined ? { filename: filename! } : { url };
                const result = await sendFile(
                    resolveKey(api.conversationId),
                    { ...args, ...source, photo: true },
                    context.telemetry,
                    context.abortSignal,
                );
                return { output: [{ type: 'text', text: result ?? 'Sent photo' }] };
            },
        }),
    );
    return tools;
}
