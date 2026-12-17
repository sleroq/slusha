import { expect, test } from 'bun:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
    createModels,
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
} from '@earendil-works/pi-ai';
import { createRegistry, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { readTraceBody } from './collector-fixture';
import { startTelemetry } from './index';

test('exports the durable and model span tree on shutdown without exposing message content', async () => {
    const disabled = startTelemetry({ LANGFUSE_PUBLIC_KEY: 'test', LANGFUSE_SECRET_KEY: 'test' });
    expect(disabled.telemetry).toBeUndefined();
    await disabled.shutdown();
    const requests: { path: string; authorization: string | null; body: string }[] = [];
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
            requests.push({
                path: new URL(request.url).pathname,
                authorization: request.headers.get('authorization'),
                body: await readTraceBody(request),
            });
            return Response.json({});
        },
    });
    const tracing = startTelemetry({
        LANGFUSE_PUBLIC_KEY: 'test-public',
        LANGFUSE_SECRET_KEY: 'test-secret',
        LANGFUSE_BASE_URL: server.url.origin,
    });

    let callbackSpan: import('@earendil-works/pi-telemetry').TelemetrySpan | undefined;
    await tracing.telemetry!.startSpan(
        { name: 'host.operation', attributes: { count: 1 } },
        async (span) => {
            callbackSpan = span;
            span.setAttributes({ count: 2, ignored: undefined });
            span.addEvent('host.ready', { ready: true });
            span.setStatus({ status: 'error' });
            span.setStatus({ status: 'ok' });
            await span.startSpan({ name: 'host.child' }, () => {});
        },
    );
    callbackSpan!.addEvent('too.late');

    const faux = fauxProvider({ provider: 'test', models: [{ id: 'model' }] });
    faux.setResponses([
        fauxAssistantMessage([fauxToolCall('lookup', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage('private response'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const harness = await Harness.open(
        new MemoryStorage(),
        { models, registry: createRegistry(), telemetry: tracing.telemetry },
        BACKGROUND_CONTEXT,
    );
    try {
        const root = await harness.root(BACKGROUND_CONTEXT, {
            agent: {
                model: { provider: 'test', modelId: 'model' },
                tools: [
                    defineTool({
                        name: 'lookup',
                        description: 'Look up an answer.',
                        parameters: obj({}),
                        async execute() {
                            return { output: [{ type: 'text', text: 'private tool result' }] };
                        },
                    }),
                ],
            },
        });
        const submission = await root.submit(
            { type: 'input', content: 'private prompt' },
            BACKGROUND_CONTEXT,
        );
        expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe('done');
        await root.waitForIdle(BACKGROUND_CONTEXT);

        const other = await harness.createConversation(
            {
                ownership: { kind: 'ownerless' },
                agent: { model: { provider: 'test', modelId: 'model' } },
            },
            BACKGROUND_CONTEXT,
        );
        faux.setResponses([
            fauxAssistantMessage('private response'),
            fauxAssistantMessage('private response'),
        ]);
        for (const conversation of [root, other]) {
            const next = await conversation.submit(
                { type: 'input', content: 'private prompt' },
                BACKGROUND_CONTEXT,
            );
            expect((await next.wait(BACKGROUND_CONTEXT)).status).toBe('done');
        }
        await harness.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
        await harness.close(BACKGROUND_CONTEXT);
        await tracing.shutdown();
        await server.stop();
    }

    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0]?.path).toBe('/api/public/otel/v1/traces');
    expect(requests[0]?.authorization).toBe(`Basic ${btoa('test-public:test-secret')}`);
    const body = requests.map((request) => request.body).join('');
    expect(body).not.toContain('private prompt');
    expect(body).not.toContain('private response');
    expect(body).not.toContain('private tool result');
    expect(body).not.toContain('test-secret');

    const spans = requests.flatMap((request) =>
        JSON.parse(request.body).resourceSpans.flatMap((resource: any) =>
            resource.scopeSpans.flatMap((scope: any) => scope.spans),
        ),
    );
    const host = spans.find((span: any) => span.name === 'host.operation');
    const child = spans.find((span: any) => span.name === 'host.child');
    expect(child.parentSpanId).toBe(host.spanId);
    expect(host.status.code).toBe(1);
    expect(host.attributes.find((attribute: any) => attribute.key === 'count').value.intValue).toBe(
        2,
    );
    expect(host.events.map((event: any) => event.name)).toEqual(['host.ready']);
    const submits = spans.filter((span: any) => span.name === 'pi.durable.submit');
    expect(submits).toHaveLength(3);
    expect(new Set(submits.map((span: any) => span.traceId)).size).toBe(3);
    function sessionId(span: typeof host) {
        return span.attributes.find((item: any) => item.key === 'session.id')?.value.stringValue;
    }
    expect(sessionId(host)).toBeUndefined();
    expect(sessionId(child)).toBeUndefined();
    const [first, second, other] = submits;
    expect(sessionId(first)).toEqual(expect.any(String));
    expect(sessionId(second)).toBe(sessionId(first));
    expect(sessionId(other)).toEqual(expect.any(String));
    expect(sessionId(other)).not.toBe(sessionId(first));
    for (const submit of submits) {
        const trace = spans.filter((span: any) => span.traceId === submit.traceId);
        expect(trace.filter((span: any) => !span.parentSpanId)).toEqual([submit]);
        expect(trace.some((span: any) => span.name === 'pi.ai.request')).toBe(true);
        expect(trace.every((span: any) => sessionId(span) === sessionId(submit))).toBe(true);
    }
    const run = spans.filter((span: any) => span.traceId === first.traceId);
    const phases = run.filter((span: any) => span.name === 'pi.durable.phase');
    expect(phases.length).toBeGreaterThan(1);
    expect(
        phases.some((span: any) => JSON.parse(attribute(span, 'output') ?? '{}').tool === 'lookup'),
    ).toBe(true);
    const requestsInRun = run.filter((span: any) => span.name === 'pi.ai.request');
    const stopReasons = requestsInRun.map(
        (span: any) => JSON.parse(attribute(span, 'output') ?? '{}').stopReason,
    );
    expect(stopReasons).toHaveLength(2);
    expect(stopReasons).toContain('toolUse');
    expect(stopReasons).toContain('stop');
    const model = requestsInRun.find(
        (span: any) => JSON.parse(attribute(span, 'output') ?? '{}').stopReason === 'stop',
    );
    expect(model).toBeDefined();
    const parent = spans.find(
        (span: any) => span.spanId === model.parentSpanId && span.traceId === model.traceId,
    );
    expect(parent).toBeDefined();
    expect(parent.name.startsWith('pi.durable.')).toBe(true);

    function attribute(
        span: { attributes: { key: string; value: { stringValue?: string } }[] },
        field: string,
    ) {
        return span.attributes.find(({ key }) => key === `langfuse.observation.${field}`)?.value
            .stringValue;
    }
    expect(JSON.parse(attribute(parent, 'input') ?? '{}')).toMatchObject({
        kind: 'run',
        phase: expect.any(String),
    });
    expect(JSON.parse(attribute(parent, 'output') ?? '{}')).toMatchObject({
        status: 'ok',
        outcome: expect.any(String),
    });
    expect(attribute(model, 'type')).toBe('generation');
    expect(attribute(model, 'model.name')).toBe('model');
    expect(JSON.parse(attribute(model, 'input') ?? '{}')).toMatchObject({
        provider: 'test',
        model: 'model',
    });
    expect(JSON.parse(attribute(model, 'output') ?? '{}')).toMatchObject({
        status: 'ok',
        stopReason: 'stop',
    });
    expect(JSON.parse(attribute(model, 'usage_details') ?? '{}')).toMatchObject({
        input: expect.any(Number),
        output: expect.any(Number),
    });
    expect(JSON.parse(attribute(model, 'cost_details') ?? '{}')).toEqual({ total: 0 });
});
