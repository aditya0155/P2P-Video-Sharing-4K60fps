'use strict';

// The host's public HTTP server must never forward requests here. Only a
// browser on this computer may ask Windows to show the consent dialog.
const http = require('node:http');
const { spawn } = require('node:child_process');
const origins = new Set(['https://stream.rydius.in', 'http://127.0.0.1:3000', 'http://localhost:3000']);
const rates = [15, 24, 30, 60, 90, 120, 144, 165, 180, 200, 240];

function validSettings(o) {
    return o && [480,720,1080,1440,2160].includes(o.height) && rates.includes(o.fps)
        && Number.isInteger(o.kbps) && o.kbps >= 500 && o.kbps <= 50000
        && [64000,96000,128000,192000].includes(o.audioBitrate) && typeof o.cbr === 'boolean';
}

function desktopServer(launch = spawn) {
    let active;
    const server = http.createServer((req, res) => {
        const origin = req.headers.origin;
        const reject = status => { res.writeHead(status); res.end(); };
        if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || !origins.has(origin)
                || req.socket.remoteAddress !== '127.0.0.1' || req.url !== '/broadcast'
                || ['forwarded','x-forwarded-for','cf-connecting-ip'].some(k => k in req.headers)) {
            return reject(403);
        }
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'OPTIONS') {
            res.setHeader('Access-Control-Allow-Methods', 'POST');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Studio-Intent');
            res.setHeader('Access-Control-Allow-Private-Network', 'true');
            return reject(204);
        }
        if (req.method !== 'POST' || req.headers['x-studio-intent'] !== 'desktop'
                || req.headers['content-type'] !== 'application/json') return reject(403);
        if (!(Number(req.headers['content-length']) <= 1024)) return reject(413);
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            if (res.destroyed) return;
            let opts;
            try { opts = JSON.parse(body); } catch { return reject(400); }
            if (!validSettings(opts)) return reject(400);
            if (active) return reject(409);
            const args = ['-u', 'windows_studio.py', '--from-studio', origin, opts.height,
                opts.fps, opts.kbps, opts.audioBitrate, Number(opts.cbr)].map(String);
            const child = active = launch('python', args, {cwd:__dirname, windowsHide:true,
                stdio:['pipe','pipe','inherit']});
            res.writeHead(200, {'Content-Type':'application/x-ndjson'});
            res.flushHeaders();
            child.stdin.on('error', () => {}); // child may exit before cancellation
            child.stdout.pipe(res, {end:false});
            child.on('error', () => res.end('{"type":"error","message":"Windows capture needs Python on this PC."}\n'));
            child.once('close', code => {
                if (active === child) active = null;
                if (!res.writableEnded) res.end(code ? '{"type":"error","message":"Windows capture exited unexpectedly."}\n' : '');
            });
            // Closing the tab, Stop, or host process exit closes stdin. The
            // helper owns cleanup of both the encoder and the relay session.
            res.once('close', () => child.stdin.end());
        });
    });
    server.requestTimeout = 5000;
    return server;
}

module.exports = { desktopServer };
