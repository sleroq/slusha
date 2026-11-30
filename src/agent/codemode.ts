import { CodemodeSandbox, type CodemodeRunOptions } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

const maxWorkers = 4;
const maxRuntimeMs = 15_000;
const maxCalls = 8;
const maxInputChars = 8_192;
let activeWorkers = 0;

class SlushaCodemodeSandbox extends CodemodeSandbox {
    override start(code: string, options: CodemodeRunOptions) {
        if (code.length > maxInputChars) throw new Error('Codemode script is too large');

        // Durable start() has no default timeout, and a script can request its own deadline.
        const remaining = maxRuntimeMs - (Date.now() - options.startedAt);
        return super.start(code, {
            ...options,
            timeoutMs: Math.max(
                0,
                Math.min(remaining, maxRuntimeMs, options.timeoutMs ?? Infinity),
            ),
            onCall(call) {
                if (call.id > maxCalls)
                    throw new Error(`Codemode allows at most ${maxCalls} calls`);
                if ((JSON.stringify(call.args)?.length ?? 0) > maxInputChars) {
                    throw new Error('Codemode call arguments are too large');
                }
                options.onCall(call);
            },
        });
    }
}

export function createSlushaCodemode() {
    const sandbox = new SlushaCodemodeSandbox({
        memoryLimitBytes: 16 * 1024 * 1024,
        acquireWorker() {
            if (activeWorkers >= maxWorkers) throw new Error('Codemode is busy');
            activeWorkers++;
            // A timed-out Bun worker can outlive its result; release only on worker exit.
            return () => {
                activeWorkers--;
            };
        },
    });

    return {
        extension: createCodemodeExtension({ sandbox, models: false }),
        close: () => sandbox.close(),
    };
}
