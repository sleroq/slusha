import { LangfuseSpanProcessor } from '@langfuse/otel';
import {
    ROOT_CONTEXT,
    SpanStatusCode,
    TraceFlags,
    trace,
    type Attributes,
    type Link,
    type Span,
    type Tracer,
} from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { CODEMODE_TOOL_NAME } from '@earendil-works/pi-durable/codemode';
import type {
    AttributeValue,
    SpanAttributes,
    SpanLink,
    SpanOptions,
    SpanStatus,
    TelemetryContext,
    TelemetryPropagation,
    TelemetrySpan,
} from '@earendil-works/pi-telemetry';
import { createTraceLookup } from './trace-url';

function isList(
    value: AttributeValue,
): value is readonly string[] | readonly number[] | readonly boolean[] {
    return Array.isArray(value);
}

function attributesFor(attributes?: SpanAttributes): Attributes {
    const result: Attributes = {};
    for (const [key, value] of Object.entries(attributes ?? {})) {
        if (value === undefined) continue;
        if (isList(value)) result[key] = value.slice();
        else result[key] = value;
    }
    return result;
}

function langfusePreview(name: string, attributes: Attributes, status: 'ok' | 'error'): Attributes {
    // Chat and delivery hooks can provide a preview instead of diagnostic metadata.
    function preview(input: Attributes, output: Attributes): Attributes {
        return {
            'langfuse.observation.input':
                attributes['langfuse.observation.input'] ?? JSON.stringify(input),
            'langfuse.observation.output':
                attributes['langfuse.observation.output'] ?? JSON.stringify({ status, ...output }),
        };
    }
    if (name === 'pi.durable.submit') {
        return preview(
            { type: attributes['submission.type'], conversationId: attributes['conversation.id'] },
            { result: attributes.result, submissionId: attributes['submission.id'] },
        );
    }
    if (name === 'pi.durable.phase') {
        const toolCallId = attributes['tool.call_id'];
        const delivered = attributes['slusha.telegram.delivered'];
        const toolName = attributes['tool.name'];
        if ((toolName === 'send_reply' || toolName === 'send_dm') && toolCallId && delivered) {
            return {
                'langfuse.observation.type': 'tool',
                'langfuse.observation.output': JSON.stringify({
                    type: 'tool-result',
                    toolCallId,
                    toolName,
                    output: delivered,
                }),
            };
        }
        return preview(
            {
                task: attributes['task.name'],
                taskId: attributes['task.id'],
                phase: attributes.phase,
                kind: attributes.kind,
                attempt: attributes.attempt,
                resumed: attributes.resumed,
            },
            { outcome: attributes.outcome, tool: attributes['tool.name'] },
        );
    }
    if (name !== 'pi.ai.request' && name !== 'pi.ai.poll') return {};

    const usage = {
        input: attributes['usage.input'],
        output: attributes['usage.output'],
        input_cached_tokens: attributes['usage.cache_read'],
        input_cache_write_tokens: attributes['usage.cache_write'],
    };
    const costUsd = attributes['cost.total'];
    return {
        ...preview(
            {
                provider: attributes.provider,
                model: attributes.model,
                reasoning: attributes.reasoning,
            },
            { stopReason: attributes.stop, ...usage, costUsd },
        ),
        'langfuse.observation.type': 'generation',
        'langfuse.observation.model.name': attributes.model,
        'langfuse.observation.usage_details': Object.values(usage).some(
            (value) => value !== undefined,
        )
            ? JSON.stringify(usage)
            : undefined,
        'langfuse.observation.cost_details':
            costUsd === undefined ? undefined : JSON.stringify({ total: costUsd }),
    };
}

function linkFor(link: SpanLink): Link | undefined {
    if (!(link.context instanceof OtelContext)) return undefined;
    const context = link.context.parent?.spanContext();
    if (!context) return undefined;
    return {
        context,
        attributes: attributesFor(link.attributes),
    };
}

class OtelContext implements TelemetryContext {
    constructor(
        protected tracer: Tracer,
        readonly parent?: Span,
    ) {}

    get propagation(): TelemetryPropagation {
        return this;
    }

    inject(context: TelemetryContext) {
        if (!(context instanceof OtelContext)) return undefined;
        const span = context.parent?.spanContext();
        if (!span) return undefined;
        return {
            traceId: span.traceId,
            spanId: span.spanId,
            traceFlags: String(span.traceFlags),
        };
    }

    extract(carrier: Parameters<TelemetryPropagation['extract']>[0]): TelemetryContext {
        const { traceId, spanId, traceFlags } = carrier ?? {};
        if (!traceId || !spanId) return new OtelContext(this.tracer);
        const parent = {
            traceId,
            spanId,
            traceFlags: Number(traceFlags) & TraceFlags.SAMPLED,
            isRemote: true,
        };
        return new OtelContext(
            this.tracer,
            trace.isSpanContextValid(parent) ? trace.wrapSpanContext(parent) : undefined,
        );
    }

    startSpan<T>(
        options: SpanOptions,
        callback: (span: TelemetrySpan) => T | Promise<T>,
    ): Promise<T> {
        const links = options.links?.flatMap((link) => {
            const native = linkFor(link);
            if (native) return [native];
            return [];
        });
        let parent = ROOT_CONTEXT;
        if (this.parent) parent = trace.setSpan(parent, this.parent);
        const attributes = attributesFor(options.attributes);
        const native = this.tracer.startSpan(options.name, { attributes, links }, parent);
        const span = new OtelSpan(this.tracer, native, options.name, attributes);
        try {
            return Promise.resolve(callback(span)).then(
                (value) => {
                    this.finishChild(span, 'ok');
                    return value;
                },
                (error) => {
                    this.finishChild(span, 'error');
                    throw error;
                },
            );
        } catch (error) {
            this.finishChild(span, 'error');
            return Promise.reject(error);
        }
    }

    protected finishChild(span: OtelSpan, status: 'ok' | 'error'): void {
        span.finish(status);
    }
}

class OtelSpan extends OtelContext implements TelemetrySpan {
    private settled = false;
    private status?: SpanStatus;
    private finishRequest?: () => void;

    constructor(
        tracer: Tracer,
        readonly native: Span,
        private readonly name: string,
        private readonly attributes: Attributes,
    ) {
        super(tracer, native);
    }

    addLink(link: SpanLink): void {
        if (this.settled) return;
        const native = linkFor(link);
        if (native) this.native.addLink(native);
    }
    addEvent(name: string, attributes?: SpanAttributes): void {
        if (!this.settled) this.native.addEvent(name, attributesFor(attributes));
    }
    setAttributes(attributes: SpanAttributes): void {
        if (this.settled) return;
        const values = attributesFor(attributes);
        Object.assign(this.attributes, values);
        this.native.setAttributes(values);
    }
    setStatus(status: SpanStatus): void {
        if (!this.settled) this.status = status;
    }
    protected override finishChild(child: OtelSpan, status: 'ok' | 'error'): void {
        const input = this.attributes['langfuse.observation.input'];
        if (child.name !== 'pi.ai.request' || typeof input !== 'string' || this.settled) {
            super.finishChild(child, status);
            return;
        }

        // Pi closes the provider span before the phase's afterResponse hook sees the result.
        // Preserve the request end time, but wait for the phase's message attributes to export it.
        const endTime = performance.timeOrigin + performance.now();
        this.finishRequest = () => {
            const output = this.attributes['langfuse.observation.output'];
            child.setAttributes({
                'langfuse.observation.input': input,
                'langfuse.observation.output': typeof output === 'string' ? output : '[]',
            });
            child.finish(status, endTime);
        };
    }

    finish(fallback: 'ok' | 'error', endTime?: number): void {
        this.finishRequest?.();
        this.finishRequest = undefined;
        this.settled = true;
        const status = this.status?.status ?? fallback;
        this.native.setAttributes(langfusePreview(this.name, this.attributes, status));
        if (this.name === 'pi.durable.phase' && this.attributes['tool.name'] === CODEMODE_TOOL_NAME)
            this.native.updateName(CODEMODE_TOOL_NAME);
        if (status === 'ok') this.native.setStatus({ code: SpanStatusCode.OK });
        else this.native.setStatus({ code: SpanStatusCode.ERROR });
        this.native.end(endTime);
    }
}

type TelemetryEnv = {
    LANGFUSE_PUBLIC_KEY?: string;
    LANGFUSE_SECRET_KEY?: string;
    LANGFUSE_BASE_URL?: string;
};

type Telemetry = {
    telemetry?: TelemetryContext;
    lookupTrace?: ReturnType<typeof createTraceLookup>;
    shutdown(): Promise<void>;
};

export function startTelemetry(env: TelemetryEnv): Telemetry {
    const {
        LANGFUSE_PUBLIC_KEY: publicKey,
        LANGFUSE_SECRET_KEY: secretKey,
        LANGFUSE_BASE_URL: baseUrl,
    } = env;
    if (!publicKey || !secretKey || !baseUrl) return { async shutdown() {} };
    const processor = new LangfuseSpanProcessor({
        publicKey,
        secretKey,
        baseUrl,
        shouldExportSpan: () => true,
        mediaUploadEnabled: false,
    });
    const provider = new BasicTracerProvider({ spanProcessors: [processor] });
    return {
        telemetry: new OtelContext(provider.getTracer('slusha.pi-durable')),
        lookupTrace: createTraceLookup(baseUrl, publicKey, secretKey),
        shutdown: () => provider.shutdown(),
    };
}
