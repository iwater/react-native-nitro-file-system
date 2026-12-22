const REGEX_META = /[.+^${}()|[\]\\]/;

const POSIX_CHAR_CLASSES: Record<string, string> = {
    alnum: 'a-zA-Z0-9',
    alpha: 'a-zA-Z',
    ascii: '\\x00-\\x7F',
    blank: ' \\t',
    cntrl: '\\x00-\\x1F\\x7F',
    digit: '0-9',
    graph: '\\x21-\\x7E',
    lower: 'a-z',
    print: '\\x20-\\x7E',
    punct: '!"#$%&\'()*+,-./:;<=>?@[\\\\\\]^_`{|}~',
    space: ' \\t\\r\\n\\v\\f',
    upper: 'A-Z',
    word: 'a-zA-Z0-9_',
    xdigit: 'a-fA-F0-9',
};

function escapeRegexChar(ch: string): string {
    return REGEX_META.test(ch) ? '\\' + ch : ch;
}

/**
 * Find the matching closing brace index for `{` at `start`, ignoring escaped
 * characters and braces inside character classes `[...]`.
 */
function findMatchingBrace(input: string, start: number): number {
    let depth = 0;
    let inClass = false;
    for (let i = start; i < input.length; i++) {
        const ch = input[i];
        if (ch === '\\' && i + 1 < input.length) {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/**
 * Split brace body on top-level commas, respecting nested braces, brackets,
 * and backslash escapes.
 */
function splitBraceParts(body: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let inClass = false;
    let start = 0;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '\\' && i + 1 < body.length) {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            if (depth > 0) depth--;
        } else if (ch === ',' && depth === 0) {
            parts.push(body.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(body.slice(start));
    return parts;
}

const MAX_RANGE_EXPANSION = 10000;

function expandRange(body: string): string[] | null {
    const match = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
    if (match) {
        const rawStart = match[1];
        const rawEnd = match[2];
        const start = parseInt(rawStart, 10);
        const end = parseInt(rawEnd, 10);
        let step = match[3] ? Math.abs(parseInt(match[3], 10)) : 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || step === 0) return null;

        const padWidth = (() => {
            const s = rawStart.startsWith('-') ? rawStart.slice(1) : rawStart;
            const e = rawEnd.startsWith('-') ? rawEnd.slice(1) : rawEnd;
            if ((s.length > 1 && s.startsWith('0')) || (e.length > 1 && e.startsWith('0'))) {
                return Math.max(s.length, e.length);
            }
            return 0;
        })();

        const count = Math.floor(Math.abs(end - start) / step) + 1;
        if (count > MAX_RANGE_EXPANSION) return null;

        const dir = start <= end ? 1 : -1;
        step *= dir;
        const out: string[] = [];
        for (let v = start; dir > 0 ? v <= end : v >= end; v += step) {
            if (padWidth > 0) {
                const neg = v < 0;
                const absStr = String(Math.abs(v)).padStart(padWidth, '0');
                out.push(neg ? `-${absStr}` : absStr);
            } else {
                out.push(String(v));
            }
        }
        return out;
    }

    const alphaMatch = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/.exec(body);
    if (alphaMatch) {
        const start = alphaMatch[1].charCodeAt(0);
        const end = alphaMatch[2].charCodeAt(0);
        let step = alphaMatch[3] ? Math.abs(parseInt(alphaMatch[3], 10)) : 1;
        if (step === 0) return null;
        const dir = start <= end ? 1 : -1;
        step *= dir;
        const out: string[] = [];
        for (let code = start; dir > 0 ? code <= end : code >= end; code += step) {
            out.push(String.fromCharCode(code));
        }
        return out;
    }

    return null;
}

/**
 * Expand bash/Node.js-style brace expressions `{a,b}`, nested braces, and
 * numeric/alpha ranges `{1..5}`, `{a..z}`.
 */
export function expandBraces(pattern: string): string[] {
    let inClass = false;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\' && i + 1 < pattern.length) {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '{') {
            const close = findMatchingBrace(pattern, i);
            if (close === -1) continue;
            const body = pattern.slice(i + 1, close);
            const prefix = pattern.slice(0, i);
            const suffix = pattern.slice(close + 1);

            const parts = splitBraceParts(body);
            let alternatives: string[] | null = null;
            if (parts.length > 1) {
                alternatives = parts;
            } else {
                alternatives = expandRange(body);
            }

            if (!alternatives) {
                // Not a valid brace expansion (e.g. `{foo}`): keep literal, continue scanning after `{`
                continue;
            }

            const expandedSuffixes = expandBraces(suffix);
            const out: string[] = [];
            for (const alt of alternatives) {
                const expandedAlts = expandBraces(alt);
                for (const ea of expandedAlts) {
                    for (const es of expandedSuffixes) {
                        out.push(prefix + ea + es);
                    }
                }
            }
            return out;
        }
    }
    return [pattern];
}

function findMatchingParen(input: string, start: number): number {
    let depth = 0;
    let inClass = false;
    for (let i = start; i < input.length; i++) {
        const ch = input[i];
        if (ch === '\\' && i + 1 < input.length) {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function splitExtglobParts(body: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let inClass = false;
    let start = 0;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '\\' && i + 1 < body.length) {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            if (depth > 0) depth--;
        } else if (ch === '|' && depth === 0) {
            parts.push(body.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(body.slice(start));
    return parts;
}

function isExtglobOp(ch: string): boolean {
    return ch === '?' || ch === '*' || ch === '+' || ch === '@' || ch === '!';
}

function parseCharClass(pattern: string, start: number): { regex: string; nextIndex: number } | null {
    let i = start + 1;
    if (i >= pattern.length) return null;

    let negated = false;
    if (pattern[i] === '!' || pattern[i] === '^') {
        negated = true;
        i++;
    }

    let body = '';
    let first = true;
    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === ']' && !first) {
            if (negated) {
                return { regex: `[^/${body}]`, nextIndex: i + 1 };
            }
            return { regex: `[${body}]`, nextIndex: i + 1 };
        }
        first = false;

        if (ch === '\\' && i + 1 < pattern.length) {
            const next = pattern[i + 1];
            body += next === ']' || next === '\\' || next === '-' ? '\\' + next : escapeRegexChar(next);
            i += 2;
            continue;
        }

        // POSIX class e.g. [:alpha:]
        if (ch === '[' && pattern[i + 1] === ':') {
            const endPosix = pattern.indexOf(':]', i + 2);
            if (endPosix !== -1) {
                const name = pattern.slice(i + 2, endPosix);
                const mapped = POSIX_CHAR_CLASSES[name];
                if (mapped) {
                    body += mapped;
                    i = endPosix + 2;
                    continue;
                }
            }
        }

        if (ch === '[' || ch === ']') {
            body += '\\' + ch;
        } else {
            body += ch;
        }
        i++;
    }

    // Unclosed `[` -> treat literally
    return null;
}

function compileSegmentFragment(pattern: string, atSegStart: boolean): string {
    let re = '';
    let i = 0;
    let segStart = atSegStart;

    while (i < pattern.length) {
        const ch = pattern[i];

        if (ch === '\\' && i + 1 < pattern.length) {
            re += escapeRegexChar(pattern[i + 1]);
            i += 2;
            segStart = false;
            continue;
        }

        // Extglob: ?(...), *(...), +(...), @(...), !(...)
        if (isExtglobOp(ch) && pattern[i + 1] === '(') {
            const close = findMatchingParen(pattern, i + 1);
            if (close !== -1) {
                const body = pattern.slice(i + 2, close);
                const parts = splitExtglobParts(body);
                const compiledParts = parts.map((p) => compileSegmentFragment(p, segStart));
                const group = `(?:${compiledParts.join('|')})`;
                const dotGuard = segStart ? '(?!\\.)' : '';
                if (ch === '?') {
                    re += `${group}?`;
                } else if (ch === '*') {
                    re += `${dotGuard}${group}*`;
                } else if (ch === '+') {
                    re += `${dotGuard}${group}+`;
                } else if (ch === '@') {
                    re += group;
                } else if (ch === '!') {
                    const tail = pattern.slice(close + 1);
                    const tailRe = compileSegmentFragment(tail, false);
                    // Negative extglob matches any non-`/` sequence not matching alternatives
                    // before the remainder of this segment.
                    re += `${dotGuard}(?!${group}${tailRe}(?:$|/))[^/]*${tailRe}`;
                    return re;
                }
                i = close + 1;
                segStart = false;
                continue;
            }
        }

        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                while (pattern[i + 1] === '*') i++;
                if (pattern[i + 1] === '/' && segStart) {
                    // Match zero or more non-dot directories
                    re += '(?:(?:[^./][^/]*/)+|)';
                    i += 2;
                    segStart = true;
                    continue;
                }
                // Match non-dot path segments across `/`
                re += segStart
                    ? '(?:[^./][^/]*(?:/[^./][^/]*)*)?'
                    : '[^/]*(?:/[^./][^/]*)*';
                i++;
                segStart = false;
                continue;
            }
            re += segStart ? '(?!\\.)[^/]*' : '[^/]*';
            i++;
            segStart = false;
            continue;
        }

        if (ch === '?') {
            re += segStart ? '(?!\\.)[^/]' : '[^/]';
            i++;
            segStart = false;
            continue;
        }

        if (ch === '[') {
            const parsed = parseCharClass(pattern, i);
            if (parsed) {
                re += segStart && parsed.regex.startsWith('[^') ? `(?!\\.)${parsed.regex}` : parsed.regex;
                i = parsed.nextIndex;
                segStart = false;
                continue;
            }
        }

        if (ch === '/') {
            re += '/';
            i++;
            segStart = true;
            continue;
        }

        re += escapeRegexChar(ch);
        i++;
        segStart = false;
    }

    return re;
}

function normalizeGlobPattern(pattern: string): string {
    let p = pattern;
    // Strip leading `./`
    while (p.startsWith('./')) {
        p = p.slice(2);
    }
    // Collapse consecutive slashes
    p = p.replace(/\/+/g, '/');
    // Strip trailing slash except root `/`
    if (p.length > 1 && p.endsWith('/')) {
        p = p.slice(0, -1);
    }
    return p;
}

export function globToRegex(pattern: string): RegExp {
    const normalized = normalizeGlobPattern(pattern);
    if (normalized === '') {
        return /^$/;
    }
    // Collapse consecutive `**` segments
    const rawSegments = normalized.split('/');
    const segments: string[] = [];
    for (const s of rawSegments) {
        if (s === '**' && segments[segments.length - 1] === '**') continue;
        segments.push(s);
    }
    // Compile segment-by-segment so negative extglob `!(...)` is scoped to its segment
    const reSegments: string[] = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (seg === '**') {
            if (i < segments.length - 1) {
                const prefix = i > 0 ? '/' : '';
                reSegments.push(prefix + '(?:(?:[^./][^/]*/)+|)');
            } else {
                // Trailing `**`: match any non-dot segment(s)
                if (i > 0) {
                    reSegments.push('(?:/[^./][^/]*(?:/[^./][^/]*)*)?');
                } else {
                    reSegments.push('[^./][^/]*(?:/[^./][^/]*)*');
                }
            }
            continue;
        }
        const prefix = i > 0 && segments[i - 1] !== '**' ? '/' : '';
        reSegments.push(prefix + compileSegmentFragment(seg, true));
    }
    return new RegExp('^' + reSegments.join('') + '$');
}

export interface CompiledGlobMatcher {
    test: (relPath: string) => boolean;
    maxDepth: number;
    hasGlobstar: boolean;
}

export function compileGlobMatcher(patterns: readonly string[]): CompiledGlobMatcher {
    const regexes: RegExp[] = [];
    let maxDepth = 0;
    let hasGlobstar = false;

    for (const raw of patterns) {
        const expandedList = expandBraces(raw);
        for (const p of expandedList) {
            const norm = normalizeGlobPattern(p);
            const segs = norm === '' ? [] : norm.split('/');
            if (norm.includes('**') || /\*\(/.test(norm) || /\+\(/.test(norm)) {
                hasGlobstar = true;
                maxDepth = Infinity;
            } else if (segs.length > maxDepth) {
                maxDepth = segs.length;
            }
            regexes.push(globToRegex(norm));
        }
    }

    return {
        test(relPath: string): boolean {
            if (regexes.length === 0) return false;
            for (let i = 0; i < regexes.length; i++) {
                if (regexes[i].test(relPath)) return true;
            }
            return false;
        },
        maxDepth: hasGlobstar ? Infinity : maxDepth,
        hasGlobstar,
    };
}
