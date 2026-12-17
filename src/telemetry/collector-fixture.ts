export async function readTraceBody(request: Request) {
    if (request.headers.get('content-encoding') !== 'gzip') return request.text();
    return new TextDecoder().decode(Bun.gunzipSync(await request.bytes()));
}
