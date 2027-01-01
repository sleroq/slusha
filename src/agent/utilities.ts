/// <reference lib="esnext.temporal" />
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, int, obj, oneOf, opt, str, tuple } from '@earendil-works/pi-schema';

export const utilityTools = [
    defineTool({
        name: 'digest',
        description:
            'Hash UTF-8 text or encoded bytes. Returns lowercase hex. Inputs are logged; never pass secrets.',
        parameters: obj({
            algorithm: oneOf(['sha256', 'sha384', 'sha512']),
            data: str(),
            encoding: opt(oneOf(['utf8', 'hex', 'base64'])),
        }),
        structuredOutputSchema: str(),
        replay: 'safe',
        async execute({ algorithm, data, encoding = 'utf8' }) {
            // Buffer silently truncates malformed hex and ignores invalid base64 characters.
            const bytes = Buffer.from(data, encoding);
            if (encoding === 'hex' && bytes.toString('hex') !== data.toLowerCase())
                throw new Error('Invalid hex');
            if (encoding === 'base64' && bytes.toString('base64') !== data)
                throw new Error('Expected standard padded base64');
            return { structuredOutput: createHash(algorithm).update(bytes).digest('hex') };
        },
    }),
    defineTool({
        name: 'random',
        description:
            'Return a random UUID, or specify a byte count for random hex. Results are recorded, not suitable for secrets.',
        parameters: obj({ bytes: opt(int({ minimum: 1, maximum: 1024 })) }),
        structuredOutputSchema: str(),
        replay: 'safe',
        async execute({ bytes }) {
            return {
                structuredOutput:
                    bytes === undefined ? randomUUID() : randomBytes(bytes).toString('hex'),
            };
        },
    }),
    defineTool({
        name: 'url',
        description:
            'Parse or resolve a URL without fetching. Optionally remove query keys, then append [key,value] pairs. Preserves duplicate keys.',
        parameters: obj({
            url: str(),
            base: opt(str()),
            remove: opt(arr(str())),
            append: opt(arr(tuple([str(), str()]))),
        }),
        structuredOutputSchema: obj({
            href: str(),
            origin: str(),
            protocol: str(),
            hostname: str(),
            port: str(),
            pathname: str(),
            hash: str(),
            params: arr(tuple([str(), str()])),
        }),
        replay: 'safe',
        async execute({ url, base, remove, append }) {
            const parsed = new URL(url, base);
            for (const key of remove ?? []) parsed.searchParams.delete(key);
            for (const [key, value] of append ?? []) parsed.searchParams.append(key, value);
            const { href, origin, protocol, hostname, port, pathname, hash } = parsed;
            return {
                structuredOutput: {
                    href,
                    origin,
                    protocol,
                    hostname,
                    port,
                    pathname,
                    hash,
                    params: [...parsed.searchParams],
                },
            };
        },
    }),
    defineTool({
        name: 'timezone',
        description:
            'Convert an ISO timestamp to an IANA zone (default UTC). Omit at for now. For a local time with no offset, supply from, e.g. {at:"2027-06-01T10:00",from:"Europe/Paris",to:"Asia/Tokyo"}. Rejects skipped or ambiguous local times.',
        parameters: obj({
            at: opt(str({ maxLength: 64 })),
            from: opt(str({ maxLength: 64 })),
            to: opt(str({ maxLength: 64 })),
        }),
        structuredOutputSchema: str(),
        replay: 'safe',
        async execute({ at, from, to = 'UTC' }, api) {
            let instant: Temporal.Instant;
            if (from !== undefined) {
                if (!at || !/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(at))
                    throw new Error('With from, supply a local date and time without an offset');
                instant = Temporal.PlainDateTime.from(at)
                    .toZonedDateTime(from, { disambiguation: 'reject' })
                    .toInstant();
            } else {
                instant =
                    at === undefined
                        ? Temporal.Instant.fromEpochMilliseconds(api.now())
                        : Temporal.Instant.from(at);
            }
            return {
                structuredOutput: instant
                    .toZonedDateTimeISO(to)
                    .toString({ timeZoneName: 'never' }),
            };
        },
    }),
];
