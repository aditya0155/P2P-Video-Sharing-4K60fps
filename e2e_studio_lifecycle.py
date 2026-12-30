"""Studio UI with synthetic tracks and a controllable publisher. Requires Playwright."""
import csv
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect

from analyze_sender import analyze

ROOT = Path(__file__).resolve().parent
URL = 'http://127.0.0.1/streaming/studio'


def serve(route):
    path = urlsplit(route.request.url).path
    if not route.request.url.startswith('http://127.0.0.1/'):
        return route.abort()
    if path == '/stream-api/studio/capabilities':
        return route.fulfill(json={'broadcast': True, 'host': True})
    if path == '/stream-api/v3/paths/list':
        return route.fulfill(json={'items': []})
    if path == '/streaming/studio':
        return route.fulfill(path=ROOT / 'studio.html')
    if path in ['/streaming/' + f for f in ('studio.js', 'studio.css', 'studio_ingest_client.js')]:
        return route.fulfill(path=ROOT / path.split('/')[-1])
    return route.abort()


SETUP = """() => {
    window.pubs = [];
    navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.getContext('2d').fillRect(0,0,30,30);
        window.source = canvas.captureStream(30).getVideoTracks()[0];
        return new MediaStream([source]);
    };
    navigator.mediaDevices.getUserMedia = async () => {
        window.mic = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0];
        if (window.delayMic) await new Promise(resolve => { window.grant = resolve; });
        return new MediaStream([mic]);
    };
    StudioIngest.createPublisher = opts => {
        const pub = {opts, stops:0, running:false, audioEnabled:false,
            async start() {
                if (window.rejectStart) throw new Error('Synthetic encoder refusal');
                this.running = true;
            },
            async stop() { this.running = false; this.stops++; },
            getStats() { return {}; }
        };
        pubs.push(pub);
        return pub;
    };
}"""


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        page = browser.new_page()
        page.set_default_timeout(3000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/*', serve)
        page.goto(URL)
        page.evaluate(SETUP)
        start = page.locator('#btn-start')
        pick = page.locator('#btn-pick-source')
        stop = page.locator('#btn-stop')
        badge = page.locator('#studio-status-text')
        mic = page.locator('#chk-mic')
        page.locator('#sel-framerate').select_option('30')
        pick.click()
        start.click()
        expect(stop).to_be_visible()
        panel = page.locator('#sender-diagnostics')
        page.evaluate("""() => {
            window.copies = [];
            Object.defineProperty(navigator, 'clipboard', {value:{
                writeText: async text => { copies.push(text); }
            }});
            window.sampleTime = 0;
            pubs[0].getStats = () => ({
                uptimeMs: ++sampleTime * 1000, lastBitrateChangeMs: 730,
                config: {label:'synthetic fixture'}, uploadRate:'unavailable',
                captureFps:null, submittedFps:28, fps:27, targetFps:30,
                videoChunks:100, encodeDelayMs:32, inFlight:2, encoderQueue:1, heldFrames:0,
                requestedBitrate:12000000, targetBitrate:4400000, bitrateChanges:2,
                queuedBytes:96000, pendingAckMs:137, uploadRetries:0,
                encoderSkipped:12, scheduleSkipped:3, uploadSkipped:7, captureSkipped:1,
                droppedVideo:4, serverDropped:5, droppedAudio:0, unchangedSlots:6, encoderRestarts:0
            });
        }""")
        expect(panel).to_be_visible()
        panel.locator('summary').press('Enter')
        snapshot = panel.locator('#sender-snapshot')
        expect(snapshot).to_be_visible()
        for value in ('source unavailable · submitted 28.0 · encoded 27.0',
                      '32 ms · in flight 2', '4.40 Mbps of 12.00 Mbps · changes 2',
                      '96000 bytes · pending batch age 137 ms',
                      'capture 1 · deadlines 3 · encoder 2 · upload 7',
                      'browser video 4 · relay video 5'):
            expect(snapshot).to_contain_text(value)
        button = panel.locator('#copy-diagnostics')
        page.evaluate("""() => {
            for (let i = 0; i < 20; i++) document.dispatchEvent(new Event('visibilitychange'));
        }""")
        assert page.evaluate('copies.length') == 0
        button.press('Enter')
        expect(panel.locator('#copy-result')).to_have_text('Copied 15 samples.')
        report = page.evaluate('copies[0]')
        summary = analyze(report)
        assert summary.startswith('Browser') and 'sourceFps  unavailable' in summary
        assert 'queuedBytes  96000 / 96000 / 96000' in summary
        rows = list(csv.DictReader(report.splitlines()))
        assert len(rows) == 15 and float(rows[0]['uptimeMs']) >= 6000
        assert all(value == '' or value.replace('.', '', 1).isdigit()
                   for row in rows for value in row.values())
        assert 'config' not in rows[0] and rows[0]['uploadBps'] == rows[0]['sourceFps'] == ''
        assert rows[0]['encoderSkippedTotal'] == '2' and rows[0]['lastBitrateChangeMs'] == '730'
        page.evaluate("""() => {
            navigator.clipboard.writeText = async () => { throw Error('unavailable'); };
            const now = performance.now.bind(performance);
            performance.now = () => now() + 16000;
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        button.click()
        manual = panel.locator('#copy-manually')
        expect(manual).to_be_visible()
        assert len(manual.input_value().splitlines()) < 16
        page.evaluate("delete performance.now")
        page.evaluate("pubs[0].opts.onEvent('error',{message:'Upload interrupted'})")
        expect(badge).to_have_text('Failed')
        expect(panel).to_be_hidden()
        expect(snapshot).to_be_empty()
        expect(manual).to_have_value('')
        expect(start).to_be_enabled(timeout=1000)
        assert page.evaluate("mic.readyState === 'ended' && source.readyState === 'live'")
        expect(mic).to_be_checked()
        expect(page.locator('#sel-framerate')).to_have_value('30')
        expect(page.locator('#studio-toast-text')).to_have_text('Upload interrupted')
        start.click()
        expect(stop).to_be_visible()
        page.evaluate("""() => {
            pubs[0].opts.onEvent('relay-live');
            pubs[0].opts.onEvent('error',{message:'obsolete'});
            pubs[1].opts.onEvent('relay-live');
        }""")
        expect(badge).to_have_text('Live', timeout=1000)
        assert page.evaluate('pubs.map(p=>p.stops)') == [1, 0]
        stop.click()
        expect(pick).to_be_enabled(timeout=1000)
        expect(badge).to_have_text('Stopped')
        pick.click()
        start.click()
        expect(stop).to_be_visible()
        end = "source.stop(); source.dispatchEvent(new Event('ended'))"
        page.evaluate(end)
        expect(pick).to_be_enabled(timeout=1000)
        expect(badge).to_have_text('Stopped')
        expect(start).to_be_disabled()
        pick.click()
        page.evaluate('window.delayMic = true')
        start.click()
        page.wait_for_function('!!window.grant', timeout=2000)
        page.evaluate(end)
        expect(pick).to_be_enabled(timeout=1000)
        page.evaluate('grant()')
        page.wait_for_function("mic.readyState === 'ended'", timeout=1000)
        expect(badge).to_have_text('Stopped')
        expect(mic).to_be_checked()
        assert page.evaluate('pubs.map(p=>p.stops)') == [1, 1, 1]
        page.evaluate('window.delayMic = false; window.rejectStart = true')
        pick.click()
        start.click()
        expect(badge).to_have_text('Failed')
        expect(start).to_be_enabled()
        expect(mic).to_be_checked()
        assert page.evaluate("mic.readyState === 'ended' && source.readyState === 'live'")
        page.evaluate('window.rejectStart = false')
        start.click()
        expect(stop).to_be_visible()
        expect(badge).to_have_text('Connecting')
        page.evaluate("pubs[4].opts.onEvent('relay-live')")
        expect(badge).to_have_text('Live')
        stop.click()
        expect(badge).to_have_text('Stopped')
        assert page.evaluate('pubs.map(p=>p.stops)') == [1, 1, 1, 1, 1]
        assert page.evaluate('pubs.every(p=>p.opts.fps === 30)')
        # Trigger only the first-frame deadline. A delayed ACK must still work.
        page.evaluate('''() => {
            const schedule = window.setTimeout;
            window.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 12000 ? 25 : ms, ...args);
        }''')
        pick.click()
        start.click()
        expect(badge).to_have_text('Waiting for relay')
        expect(page.locator('#transport-note')).to_contain_text('has not received frames', timeout=500)
        page.evaluate("pubs[5].opts.onEvent('relay-live')")
        expect(badge).to_have_text('Live')
        stop.click()
        expect(badge).to_have_text('Stopped')

        # A separate sound pick must not change the picture, publish a second
        # video track or leave a capture alive after Stop.
        pick.click()
        add_sound = page.locator('#btn-share-sound')
        expect(add_sound).to_be_visible()
        page.evaluate("""() => {
            window.picture = source;
            navigator.mediaDevices.getDisplayMedia = async () => {
                const c = document.createElement('canvas');
                window.extraVideo = c.captureStream().getVideoTracks()[0];
                const mixer = new AudioContext().createMediaStreamDestination();
                window.sharedSound = mixer.stream.getAudioTracks()[0];
                return new MediaStream([extraVideo, sharedSound]);
            };
        }""")
        add_sound.click()
        expect(add_sound).to_be_hidden()
        expect(page.locator('#chk-system-audio')).to_be_checked()
        assert page.evaluate("""picture.readyState === 'live' && extraVideo.readyState === 'ended'
            && sharedSound.readyState === 'live'
            && document.querySelector('#studio-preview').srcObject.getVideoTracks()[0] === picture""")
        page.locator('label[for="chk-mic"]').click()
        start.click()
        expect(stop).to_be_visible()
        assert page.evaluate('Boolean(pubs[6].opts.audioInput)')
        stop.click()
        expect(badge).to_have_text('Stopped')
        assert page.evaluate("sharedSound.readyState === 'ended'")
        page.locator('#sel-framerate').select_option('240')
        expect(page.locator('#sel-framerate')).to_have_value('240')
        page.evaluate(SETUP)
        pick.click()
        expect(page.locator('#preview-paused')).to_be_visible()
        add_sound.click()
        expect(page.locator('#audio-preflight-text')).to_contain_text('picker returned video only')
        expect(page.locator('#studio-toast-text')).not_to_contain_text('No sound was shared')
        # A Firefox picker cannot grant tab/system audio. Don't offer a retry loop.
        page.add_init_script("""Object.defineProperty(navigator,'userAgent',{value:'Firefox/162.0'});
                              Object.defineProperty(navigator,'platform',{value:'Win32'})""")
        page.reload()
        page.evaluate(SETUP)
        pick.click()
        expect(add_sound).to_be_hidden()
        expect(page.locator('#btn-audio-recovery')).to_be_hidden()
        expect(page.locator('#audio-preflight-text')).to_contain_text('whole display')
        # Simulate consent and the first relay acknowledgement, without opening
        # a desktop picker or recording any part of the actual desktop.
        page.evaluate("""() => {
            const fetch = window.fetch;
            window.fetch = (url, options) => {
                if (!String(url).includes('127.0.0.1:17321')) return fetch(url, options);
                window.desktopSettings = JSON.parse(options.body);
                window.desktopSignal = options.signal;
                return new Response(new ReadableStream({ start(controller) {
                    window.send = event => controller.enqueue(new TextEncoder().encode(JSON.stringify(event)+'\\n'));
                    options.signal.addEventListener('abort', () => controller.close());
                }}));
            };
        }""")
        page.locator('#sel-framerate').select_option('120')
        desktop = page.locator('#btn-desktop-audio')
        desktop.click()
        page.wait_for_function('() => window.desktopSignal')
        assert page.evaluate("desktopSettings.fps === 120 && source.readyState === 'live'")
        page.evaluate("send({type:'cancelled'})")
        expect(badge).to_have_text('Stopped')
        assert page.evaluate("source.readyState === 'live'")
        desktop.click()
        page.wait_for_function('() => !desktopSignal.aborted')
        page.evaluate("send({type:'approved'})")
        expect(badge).to_have_text('Connecting')
        assert page.evaluate("source.readyState === 'ended'")
        page.evaluate("""() => {
            Object.defineProperty(navigator, 'clipboard', {value:{
                writeText: async text => { window.nativeReport = text; }
            }});
            send({type:'stats', fps:0, acknowledgedFrames:0, parsedFps:119, queued:118,
                  bitrate:0, intervalMs:1000, uptimeMs:1000, pendingFrames:1, pendingAckMs:990,
                  lastAckAgeMs:null, maxAckMs:null, dropped:0, relayDroppedTotal:null});
        }""")
        panel.locator('summary').press('Enter')
        expect(badge).to_have_text('Connecting')
        expect(snapshot).to_contain_text('Pending upload age 990 ms')
        expect(snapshot).to_contain_text('last acknowledgement none yet')
        expect(snapshot).to_contain_text('none completed')
        button.click()
        expect(panel.locator('#copy-result')).to_have_text('Copied 1 sample.')
        pending = list(csv.DictReader(page.evaluate('nativeReport').splitlines()))[0]
        assert pending['pendingAckMs'] == '990' and pending['pendingFrames'] == '1'
        assert pending['acknowledgedFrames'] == pending['acknowledgedFps'] == pending['acknowledgedBps'] == '0'
        assert pending['lastAckAgeMs'] == pending['maxAckMs'] == pending['relayDroppedTotal'] == ''
        page.evaluate("""send({type:'live',width:1920,height:1080,encoder:'copy'});
            send({type:'level',percent:42});
            send({type:'stats',fps:117,bitrate:9000000,dropped:2,queued:4})""")
        expect(badge).to_have_text('Live')
        expect(page.locator('#meter-fps')).to_have_text('117')
        expect(snapshot).to_contain_text('H.264 read from FFmpeg unavailable')
        expect(snapshot).to_contain_text('relay drops 2')
        page.evaluate("""() => {
            send({type:'stats', fps:95, parsedFps:119, queued:28, bitrate:8200000,
                  intervalMs:1100, uptimeMs:2100, maxQueueWaitMs:214, maxPtsGapMs:16.7,
                  maxAckMs:350, pendingAckMs:null, pendingFrames:0, lastAckAgeMs:0, retriesTotal:1, dropped:0, relayDroppedTotal:null});
        }""")
        expect(snapshot).to_contain_text('H.264 read from FFmpeg 119 · acknowledged 95')
        expect(snapshot).to_contain_text('relay drops unavailable')
        expect(snapshot).to_contain_text('wait before upload 214 ms')
        expect(page.locator('#meter-dropped')).to_have_text('—')
        button.click()
        expect(panel.locator('#copy-result')).to_have_text('Copied 3 samples.')
        expect(snapshot).to_contain_text('Pending upload age none')
        expect(snapshot).to_contain_text('last acknowledgement 0 ms ago')
        report = page.evaluate('nativeReport')
        summary = analyze(report)
        assert summary.startswith('Windows native') and 'Insufficient evidence' in summary
        rows = list(csv.DictReader(report.splitlines()))
        assert rows.pop(0) == pending
        assert rows[0]['pendingAckMs'] == rows[0]['lastAckAgeMs'] == ''
        assert rows[1]['pendingAckMs'] == '' and rows[1]['lastAckAgeMs'] == '0'
        assert rows[0]['parsedFps'] == '' and rows[0]['relayDroppedTotal'] == '2'
        assert rows[1]['sourceFps'] == rows[1]['submittedFps'] == rows[1]['relayDroppedTotal'] == ''
        assert rows[1]['maxAckMs'] == '350' and rows[1]['acknowledgedFps'] == '95'
        assert rows[1]['parsedFps'] == '119' and rows[1]['maxPtsGapMs'] == '16.7'
        page.evaluate("send({type:'stats',fps:120,queued:0,bitrate:9000000,relayDroppedTotal:0})")
        expect(page.locator('#meter-dropped')).to_have_text('0')
        expect(page.locator('#chk-system-audio')).to_be_checked()
        expect(page.locator('#sel-framerate')).to_be_disabled()
        assert page.evaluate("document.querySelector('#outgoing-level').style.width === '42%'")
        stop.click()
        expect(badge).to_have_text('Stopped')
        assert page.evaluate("desktopSignal.aborted")
        expect(panel).to_be_hidden()
        expect(snapshot).to_be_empty()
        expect(page.locator('#sel-framerate')).to_be_enabled()
        pick.click()
        if mic.is_checked():
            page.locator('label[for="chk-mic"]').click()
        start.click()
        expect(stop).to_be_visible()
        expect(page.locator('#audio-hint')).to_have_text('Video only. No audio is being sent.')
        stop.click()
        expect(badge).to_have_text('Stopped')
        assert not errors, errors
        browser.close()
        print('Studio failure, immediate retry, stale events, stop and capture loss passed')


if __name__ == '__main__':
    main()
