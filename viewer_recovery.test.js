'use strict';

// Exercise the shipped closures with deterministic browser clocks and I/O.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function load(start, end, globals) {
    const from = app.indexOf(start);
    const to = app.indexOf(end, from);
    assert.ok(from >= 0 && to > from, 'missing viewer code');
    const context = vm.createContext({
        window: { location: { origin: 'http://localhost:3000' } },
        AbortController, URL, setTimeout, clearTimeout, ...globals
    });
    vm.runInContext(app.slice(from, to), context);
    return context;
}

for (const [hint, ttl] of [['25000', 25000], ['30000', 30000], [null, 30000],
                           ['invalid', 30000], ['86400000', 600000]]) {
    test('ICE cache lifetime for header ' + hint, async () => {
        let now = 1000;
        let requests = 0;
        const context = load('let cachedIceServers = null;', 'async function connectStream()', {
            Date: { now: () => now }, performance: { now: () => now },
            async fetch() {
                requests++;
                now += 1000; // Include network time in the credential lifetime.
                return {
                    ok: true, headers: { get: (name) => name === 'X-Rydius-Ice-Cache-Ms' ? hint : null },
                    json: async () => ({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] })
                };
            }
        });
        const get = () => context.fetchIceServers();
        const results = await Promise.all([get(), get()]);
        assert.equal(results[0].length, 1);
        assert.equal(requests, 1);
        now = 1000 + ttl - 1;
        await get();
        assert.equal(requests, 1, 'refetched before expiry');
        now++;
        await get();
        assert.equal(requests, 2, 'kept stale credentials or a failed relay fallback');
    });
}
