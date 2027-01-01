const maxSvgBytes = 256 * 1024;

export async function renderSvg(bytes: Uint8Array, size: number, signal?: AbortSignal) {
    if (bytes.length > maxSvgBytes) throw new Error('SVG exceeds 256 KiB');
    const svg = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Only standalone vector artwork. No embedded images, DTDs or external resources.
    if (
        !/^\s*<svg[\s>]/.test(svg) ||
        /<\?|<!DOCTYPE|<!ENTITY|<(?:[\w.-]+:)?(?:image|script|foreignObject|filter)\b|\bhref\s*=|@import|url\(\s*(?!#)/i.test(
            svg,
        )
    )
        throw new Error(
            'Use a standalone <svg> without external references, images, filters or scripts',
        );

    // Stdin gives librsvg no base URI for file access. Bound both axes and the renderer process.
    const limits =
        process.platform === 'linux' ? ['prlimit', '--as=536870912', '--cpu=4', '--'] : [];
    const timeout = AbortSignal.timeout(5000);
    const child = Bun.spawn(
        [
            ...limits,
            'rsvg-convert',
            '--keep-aspect-ratio',
            '--width',
            String(size),
            '--height',
            String(size),
        ],
        {
            stdin: bytes,
            stdout: 'pipe',
            stderr: 'ignore',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            env: {
                PATH: process.env.PATH,
                LANG: 'C.UTF-8',
                FONTCONFIG_FILE: process.env.FONTCONFIG_FILE,
            },
        },
    );
    const [png, status] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
    signal?.throwIfAborted();
    if (status !== 0 || !png.length) throw new Error('Invalid SVG or rendering limit exceeded');
    return png;
}
