import { z } from 'zod';

const projects = z.object({ data: z.tuple([z.object({ id: z.string().min(1) })]) });
const observations = z.object({
    data: z.array(z.object({ id: z.string().min(1), traceId: z.string() })),
});

type TraceStatus = { status: 'ready'; url: string } | { status: 'pending' | 'unavailable' };
export type TraceLookup = (traceId: string) => Promise<TraceStatus>;

export function createTraceLookup(
    baseUrl: string,
    publicKey: string,
    secretKey: string,
): TraceLookup {
    const base = baseUrl.replace(/\/+$/, '');
    const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`;
    let projectId: string | undefined;

    function request(path: string) {
        return fetch(`${base}${path}`, {
            headers: { authorization },
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
        });
    }

    async function findObservation(traceId: string, type?: 'GENERATION') {
        const query = new URLSearchParams({ fields: 'core', limit: '1', traceId });
        if (type) query.set('type', type);
        const response = await request(`/api/public/v2/observations?${query}`);
        if (!response.ok) throw new Error(`Langfuse observation lookup failed: ${response.status}`);
        const { data } = observations.parse(await response.json());
        return data.find((observation) => observation.traceId === traceId);
    }

    return async (traceId) => {
        try {
            // The trace's Messages view shows only this turn. The generation input shows
            // the privacy-filtered history the bot sent with the request.
            const generation = await findObservation(traceId, 'GENERATION');
            if (!generation && !(await findObservation(traceId))) return { status: 'pending' };

            if (!projectId) {
                const project = await request('/api/public/projects');
                if (!project.ok) return { status: 'unavailable' };
                projectId = projects.parse(await project.json()).data[0].id;
            }
            const url = `${base}/project/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`;
            return {
                status: 'ready',
                url: generation ? `${url}?observation=${encodeURIComponent(generation.id)}` : url,
            };
        } catch {
            return { status: 'unavailable' };
        }
    };
}
