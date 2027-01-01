import { readFileSync } from 'node:fs';
import {
    CodemodeSandbox,
    type CodemodeOutcome,
    type CodemodeResult,
    type CodemodeRun,
    type CodemodeRunOptions,
} from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

const prelude = readFileSync(new URL('./quickjs.js', import.meta.url), 'utf8');
const preludeVersion = Bun.hash(prelude).toString(16);
const maxWorkers = 8;
const maxRuntimeMs = 30_000;
const maxCalls = 8;
const maxScriptChars = 16_384;
const maxCallArgsChars = 8_192;
export const codemodeLimits = `Limits: ${maxScriptChars} characters of source, ${maxCalls} calls per script, ${maxCallArgsChars} characters per call for JSON arguments.`;
let activeWorkers = 0;
const workerWaiters: (() => void)[] = [];

function waitForWorkerSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
        function wake() {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        function onAbort() {
            const index = workerWaiters.indexOf(wake);
            if (index >= 0) workerWaiters.splice(index, 1);
            reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        }
        workerWaiters.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

class SlushaCodemodeSandbox extends CodemodeSandbox {
    override start(code: string, options: CodemodeRunOptions): CodemodeRun {
        if (code.length > maxScriptChars) {
            throw new Error(
                `Codemode script is too large: ${code.length} characters (maximum ${maxScriptChars}).`,
            );
        }

        code = prelude + code;

        // Bound each execution attempt independently so crash replays >30s after startedAt
        // still have time to replay their recorded journal.
        const timeoutMs = Math.max(0, Math.min(maxRuntimeMs, options.timeoutMs ?? maxRuntimeMs));
        const runOptions: CodemodeRunOptions = {
            ...options,
            timeoutMs,
            // Replay only with the same guest helpers as the original run.
            onStarted: (fingerprint) => options.onStarted?.(fingerprint + ':' + preludeVersion),
            onCall(call) {
                if (call.id > maxCalls) {
                    throw new Error(
                        `Codemode allows at most ${maxCalls} calls per script. Call ${call.id} was rejected.`,
                    );
                }
                const argsChars = JSON.stringify(call.args)?.length ?? 0;
                if (argsChars > maxCallArgsChars) {
                    throw new Error(
                        `Codemode call ${call.id} arguments are too large: ${argsChars} JSON characters (maximum ${maxCallArgsChars}).`,
                    );
                }
                options.onCall(call);
            },
        };

        if (activeWorkers < maxWorkers) return super.start(code, runOptions);

        let inner: CodemodeRun | undefined;
        let queuedAborted = false;
        const result: Promise<CodemodeResult> = (async () => {
            while (activeWorkers >= maxWorkers) {
                try {
                    await waitForWorkerSlot(options.signal);
                } catch (error) {
                    queuedAborted = true;
                    throw error;
                }
            }
            inner = super.start(code, runOptions);
            return inner.result;
        })();

        return {
            result,
            get finished() {
                return inner ? inner.finished : queuedAborted;
            },
            deliver(seq: number, now: number, id: number, outcome: CodemodeOutcome) {
                if (!inner) throw new Error('Codemode run has not started yet');
                inner.deliver(seq, now, id, outcome);
            },
        };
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
                const next = workerWaiters.shift();
                next?.();
            };
        },
    });

    return {
        extension: createCodemodeExtension({ sandbox, models: false }),
        close: () => sandbox.close(),
    };
}
