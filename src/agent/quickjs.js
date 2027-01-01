// Runs in the QuickJS guest, not in Bun. No host calls or state between scripts.
globalThis.TextEncoder = class TextEncoder {
    encode(text = '') {
        const bytes = unescape(encodeURIComponent(String(text).toWellFormed()));
        return Uint8Array.from(bytes, (c) => c.charCodeAt(0));
    }
};

globalThis.TextDecoder = class TextDecoder {
    constructor(label = 'utf-8') {
        if (!/^utf-?8$/i.test(label)) throw new RangeError('Only UTF-8 is supported');
    }

    decode(input) {
        const bytes = ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(input);
        // Decode strictly: invalid UTF-8 must not silently change a file.
        return decodeURIComponent(bytes.toHex().replace(/../g, '%$&')).replace(/^\uFEFF/, '');
    }
};

globalThis.csv = {
    parse(text) {
        const rows = [];
        let row = [];
        // Each match consumes a whole field, including its delimiter or line ending.
        const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
        let start = text.startsWith('\uFEFF') ? 1 : 0;
        while (start < text.length) {
            field.lastIndex = start;
            const match = field.exec(text);
            if (!match) throw new Error('Invalid CSV at character ' + start);
            row.push(match[2] ?? match[1].replaceAll('""', '"'));
            start = field.lastIndex;
            if (match[3] !== ',') {
                rows.push(row);
                row = [];
            }
        }
        if (row.length) rows.push([...row, '']);
        return rows;
    },
    stringify(rows) {
        function quote(value) {
            const text = String(value ?? '');
            return !text || /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
        }
        return rows.map((row) => row.map(quote).join(',')).join('\r\n');
    },
};
