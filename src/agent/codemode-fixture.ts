import { fauxToolCall } from '@earendil-works/pi-ai';

export function fauxCodemodeCall(tool: string, args: Record<string, string | number>) {
    return fauxToolCall('codemode', {
        code: `return await tools.${tool}(${JSON.stringify(args)});`,
    });
}
