require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const scheduler = require('./scheduler');
const messageHandler = require('./message_handler');

const TARGET_PHONE = process.env.TARGET_PHONE || '917054406788';
const TARGET_JID = `${TARGET_PHONE}@s.whatsapp.net`;
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;

let globalSock = null;
let ghostHeartbeat = null;
let isStarting = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let stableTimer = null;
let startupAlertSent = false;
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

process.on('unhandledRejection', (err) => {
    console.error('⚠️ Unhandled Rejection:', err?.message || err);
});

async function cleanZombieVideos() {
    try {
        const files = await fs.promises.readdir(__dirname);
        const now = Date.now();
        for (const file of files) {
            if (file.startsWith('vid_') && file.endsWith('.mp4')) {
                const filePath = path.join(__dirname, file);
                try {
                    const stats = await fs.promises.stat(filePath);
                    if (now - stats.mtimeMs > 3600000) {
                        await fs.promises.unlink(filePath);
                    }
                } catch (e) {}
            }
        }
    } catch (e) {}
}

cleanZombieVideos();
setInterval(cleanZombieVideos, 6 * 60 * 60 * 1000);

async function getWaVersion() {
    const now = Date.now();
    if (cachedWaVersion && (now - cachedWaVersionAt) < WA_VERSION_TTL_MS) {
        return { version: cachedWaVersion, isLatest: true, cached: true };
    }
    try {
        const res = await fetchLatestBaileysVersion();
        if (res && res.isLatest && Array.isArray(res.version)) {
            cachedWaVersion = res.version;
            cachedWaVersionAt = now;
            return { version: res.version, isLatest: true, cached: false };
        }
        if (cachedWaVersion) {
            return { version: cachedWaVersion, isLatest: true, cached: true };
        }
        return { version: res.version, isLatest: !!res?.isLatest, cached: false };
    } catch (e) {
        if (cachedWaVersion) {
            return { version: cachedWaVersion, isLatest: true, cached: true };
        }
        throw e;
    }
}

function scheduleReconnect(reasonLabel) {
    if (reconnectTimer) return;
    const isReplaced = reasonLabel === DisconnectReason.connectionReplaced || reasonLabel === 440;
    const delayMs = isReplaced
        ? 60000
        : Math.min(60000, 5000 * Math.pow(2, Math.min(reconnectAttempt, 4)));
    reconnectAttempt++;
    console.log(`❌ Connection Closed (${reasonLabel}). Reconnecting in ${delayMs / 1000}s...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
    }, delayMs);
}

// Boot Express Dashboard & Scheduler (Passes the active WhatsApp socket)
scheduler.start(() => globalSock);

async function startBot() {
    if (isStarting) return;
    isStarting = true;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (stableTimer) {
        clearTimeout(stableTimer);
        stableTimer = null;
    }
    if (ghostHeartbeat) {
        clearInterval(ghostHeartbeat);
        ghostHeartbeat = null;
    }

    if (globalSock) {
        const oldSock = globalSock;
        globalSock = null;
        try { oldSock.ev.removeAllListeners(); } catch (e) {}
        try { oldSock.ws?.close(); } catch (e) {}
    }

    try {
        console.log('\n⏳ Booting Modular Architecture...');
        const { version, isLatest, cached } = await getWaVersion();
        console.log(`📡 WhatsApp v${version.join('.')} (Latest: ${isLatest}${cached ? ', cached' : ''})`);

        const { state, saveCreds } = await useMultiFileAuthState('auth_baileys');

        const sock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: 'error' }),
            // 🛑 Changed to Ubuntu/Chrome to prevent macOS desktop "always-on" flags
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000
        });

        globalSock = sock;

        sock.ev.on('creds.update', saveCreds);
        sock.ev.on('connection.update', (u) => {
            if (globalSock !== sock) return;
            const { connection, lastDisconnect, qr } = u;
            if (qr) {
                console.log('\n========== SCAN QR FOR RASHI-BOT ==========');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'open') {
                console.log('\n🟢 Rashi Bot v5 (Microservices Edition) Online\n');

                if (stableTimer) clearTimeout(stableTimer);
                stableTimer = setTimeout(() => {
                    reconnectAttempt = 0;
                }, 30000);

                // Provide socket to message handler for background crons
                messageHandler.setSocket(sock);

                // Send Startup Notification to user once per process boot
                if (!startupAlertSent) {
                    startupAlertSent = true;
                    setTimeout(() => {
                        if (globalSock !== sock) return;
                        sock.sendMessage('919140770471@s.whatsapp.net', {
                            text: '🟢 *System Alert:* Primary Bot (Rashi v5) has successfully started and is now fully functional!'
                        }).catch((e) => {
                            console.error('Failed to send startup notification', e?.message || e);
                        });
                    }, 3000);
                }

                // Subscribe to live presence updates for the default recipient
                try {
                    Promise.resolve(sock.presenceSubscribe(TARGET_JID)).catch(() => {});
                } catch (e) {}

                // 🛑 EXPLICITLY FORCE OFFLINE ON BOOT
                try {
                    Promise.resolve(sock.sendPresenceUpdate('unavailable')).catch(() => {});
                } catch (e) {}

                // 🛑 THE GHOST HEARTBEAT: Forces offline status every 30 seconds
                if (ghostHeartbeat) clearInterval(ghostHeartbeat);
                ghostHeartbeat = setInterval(() => {
                    try {
                        if (globalSock === sock) {
                            Promise.resolve(sock.sendPresenceUpdate('unavailable')).catch(() => {});
                        }
                    } catch (e) {}
                }, 30000);
            }

            if (connection === 'close') {
                // 🛑 Kill timers on disconnect to prevent memory leaks
                if (ghostHeartbeat) {
                    clearInterval(ghostHeartbeat);
                    ghostHeartbeat = null;
                }
                if (stableTimer) {
                    clearTimeout(stableTimer);
                    stableTimer = null;
                }

                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const errMsg = lastDisconnect?.error?.message || '';

                if (statusCode === DisconnectReason.loggedOut) {
                    console.log('⚠️ Session Invalid (401/loggedOut). Wiping old session data to generate a new QR Code...');
                    try { fs.rmSync(path.join(__dirname, 'auth_baileys'), { recursive: true, force: true }); } catch (e) {}
                    console.log('🔄 Exiting process to allow a clean restart...');
                    process.exit(1);
                } else {
                    const reasonText = statusCode ? `code=${statusCode}${errMsg ? ', msg=' + errMsg : ''}` : (errMsg || 'unknown');
                    scheduleReconnect(statusCode === DisconnectReason.connectionReplaced ? DisconnectReason.connectionReplaced : reasonText);
                }
            }
        });

        // 🛑 NEW: Catch presence updates and overwrite the temporary memory state
        sock.ev.on('presence.update', m => {
            if (m.id === TARGET_JID) {
                const db = require('./database');
                const presenceNode = Object.values(m.presences)[0];
                if (presenceNode) {
                    db.currentPresence.status = presenceNode.lastKnownPresence || 'offline';
                    if (presenceNode.lastSeen) db.currentPresence.lastSeen = presenceNode.lastSeen;
                }
            }
        });

        // Send all messages to the muscle file
        sock.ev.on('messages.upsert', async m => {
            try {
                await messageHandler.handle(sock, m);
                // 🛑 RE-ASSERT OFFLINE: Immediately after any message is processed
                Promise.resolve(sock.sendPresenceUpdate('unavailable')).catch(() => {});
            }
            catch (e) { console.error('❌ Message Error:', e.message); }
        });
    } catch (err) {
        console.error('❌ Boot Error:', err?.message || err);
        scheduleReconnect(err?.message || 'boot-error');
    } finally {
        isStarting = false;
    }
}

startBot();
