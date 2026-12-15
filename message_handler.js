require('dotenv').config();
const { delay } = require('@whiskeysockets/baileys');
const { google } = require('googleapis');
const exec = require('yt-dlp-exec');
const fs = require('fs');
const path = require('path');
const { exec: cpExec } = require('child_process');
const os = require('os');
const db = require('./database');
const systemVitals = require('./system_vitals');
const Groq = require('groq-sdk');

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const DRIVE_FOLDER_ID = process.env.DRIVE_FOLDER_ID || "1Ne1ENfG3xhJ0JMolEb-e4_SlhpMJJNxP";
const DRIVE_KEY_FILE = process.env.DRIVE_CREDENTIALS_FILE 
    ? path.resolve(__dirname, process.env.DRIVE_CREDENTIALS_FILE) 
    : path.join(__dirname, 'drive_pass.json');

let drive = null;
function getDriveClient() {
    if (!drive && fs.existsSync(DRIVE_KEY_FILE)) {
        try {
            const auth = new google.auth.GoogleAuth({
                keyFile: DRIVE_KEY_FILE,
                scopes: ['https://www.googleapis.com/auth/drive.file']
            });
            drive = google.drive({ version: 'v3', auth });
        } catch (e) {
            console.error("❌ Drive Auth Init Error:", e.message);
        }
    }
    return drive;
}

async function uploadToDrive(filePath, fileName) {
    try {
        const driveClient = getDriveClient();
        if (!driveClient) {
            console.error("❌ Google Drive credentials not configured or file not found:", DRIVE_KEY_FILE);
            return null;
        }
        console.log("☁️⬆️ Uploading with Validated Identity...");
        
        let mime = 'application/octet-stream';
        const lowerPath = filePath.toLowerCase();
        if (lowerPath.endsWith('.mp4')) mime = 'video/mp4';
        else if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) mime = 'image/jpeg';
        else if (lowerPath.endsWith('.png')) mime = 'image/png';
        else if (lowerPath.endsWith('.webm')) mime = 'video/webm';

        const file = await driveClient.files.create({ 
            resource: { name: fileName, parents: [DRIVE_FOLDER_ID] }, 
            media: { mimeType: mime, body: fs.createReadStream(filePath) }, 
            fields: 'id, webViewLink' 
        });
        await driveClient.permissions.create({ fileId: file.data.id, requestBody: { role: 'reader', type: 'anyone' } });
        return file.data.webViewLink;
    } catch (error) { console.error("❌ Drive Error:", error.message); return null; }
}

function runShellCommand(cmd, cwd = __dirname) {
    return new Promise((resolve) => {
        const execOptions = {
            cwd,
            env: {
                ...process.env,
                PATH: (process.env.PATH || '') + ':/usr/local/bin:/usr/bin:~/.nvm/versions/node/' + process.version + '/bin'
            },
            maxBuffer: 1024 * 1024 * 5
        };
        cpExec(cmd, execOptions, (err, stdout, stderr) => {
            resolve({
                success: !err,
                code: err ? (err.code || 1) : 0,
                error: err ? err.message : null,
                stdout: (stdout || '').toString().trim(),
                stderr: (stderr || '').toString().trim()
            });
        });
    });
}


const pendingDownloads = new Map();

let activeSock = null;
let lastYtDlpUpdateAt = 0;

function extractYtDlpError(err) {
    const raw = (err && (err.stderr || err.shortMessage || err.message)) ? String(err.stderr || err.shortMessage || err.message) : 'Unknown yt-dlp error';
    const errorLines = raw
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => /^ERROR:/i.test(l));
    if (errorLines.length > 0) {
        return errorLines.join(' | ').substring(0, 350);
    }
    const cleaned = raw.replace(/^Command failed with exit code \d+:\s*\S+yt-dlp[^\n]*\n?/i, '').trim();
    return (cleaned || raw).substring(0, 350);
}

async function maybeUpdateYtDlp() {
    const now = Date.now();
    if (now - lastYtDlpUpdateAt < 6 * 60 * 60 * 1000) {
        return false;
    }
    lastYtDlpUpdateAt = now;
    await exec('', { update: true });
    return true;
}

async function withTempCookies(useCookies, fn) {
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    let tempCookiePath = null;
    if (useCookies && fs.existsSync(cookiesPath)) {
        tempCookiePath = path.join(os.tmpdir(), `ytdlp_cookies_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);
        fs.copyFileSync(cookiesPath, tempCookiePath);
    }
    try {
        return await fn(tempCookiePath);
    } finally {
        if (tempCookiePath && fs.existsSync(tempCookiePath)) {
            try { fs.unlinkSync(tempCookiePath); } catch (e) {}
        }
    }
}

async function fetchMediaInfo(url, useCookies) {
    return withTempCookies(useCookies, async (cookieFile) => {
        const execOpts = {
            dumpJson: true,
            noWarnings: true,
            playlistEnd: 1,
            jsRuntimes: 'node'
        };
        if (cookieFile) execOpts.cookies = cookieFile;
        const res = await exec(url, execOpts);
        if (typeof res === 'string') {
            const firstJsonLine = res.split(/\r?\n/).find(line => line.trim().startsWith('{'));
            return firstJsonLine ? JSON.parse(firstJsonLine) : JSON.parse(res);
        }
        return res;
    });
}

async function executeDownload(url, maxQuality, sender, sock, useCookies = true) {
    const dlDir = path.join(__dirname, `dl_${Date.now()}`);
    fs.mkdirSync(dlDir, { recursive: true });
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    
    let hasFfmpeg = false;
    let ffmpegLocation = null;
    try {
        ffmpegLocation = require('ffmpeg-static');
        if (ffmpegLocation) hasFfmpeg = true;
    } catch (e) {
        try {
            require('child_process').execSync('ffmpeg -version', { stdio: 'ignore' });
            hasFfmpeg = true;
        } catch (err) {}
    }

    let formatString = hasFfmpeg ? 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best' : 'best[ext=mp4]/best';
    if (maxQuality) {
        formatString = hasFfmpeg 
            ? `bestvideo[height<=${maxQuality}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${maxQuality}][ext=mp4]/best`
            : `best[height<=${maxQuality}][ext=mp4]/best`;
    }

    const runYtDlpDownload = async (tryCookies) => {
        await withTempCookies(tryCookies, async (cookieFile) => {
            const execOpts = {
                output: path.join(dlDir, '%(autonumber)s.%(ext)s'),
                format: formatString,
                playlistEnd: 10, // Max 10 items to prevent massive YouTube playlist accidents
                jsRuntimes: 'node'
            };
            if (ffmpegLocation) execOpts.ffmpegLocation = ffmpegLocation;
            if (cookieFile) execOpts.cookies = cookieFile;
            await exec(url, execOpts);
        });
    };

    const doDownload = async (tryCookies) => {
        let msg = maxQuality ? `⬇️ Downloading (Max ${maxQuality}p)...` : `⬇️ Downloading (Best possible quality)...`;
        if (!hasFfmpeg) msg += "\n\n⚠️ *Note:* `ffmpeg` is missing. Quality is capped to 720p.";
        
        await sock.sendMessage(sender, { text: msg });
        await runYtDlpDownload(tryCookies);
        
        const files = fs.readdirSync(dlDir);
        if (files.length === 0) {
            throw new Error("No files downloaded.");
        }
        
        await sock.sendMessage(sender, { text: `☁️ Uploading ${files.length} item(s) to Drive...` });
        
        let links = [];
        for (const file of files) {
            const filePath = path.join(dlDir, file);
            const link = await uploadToDrive(filePath, `saved_${Date.now()}_${file}`);
            if (link) links.push(link);
        }
        
        if (links.length > 0) {
            await sock.sendMessage(sender, { text: `✅ Done!\n\n` + links.join("\n") });
        } else {
            await sock.sendMessage(sender, { text: "❌ Upload Fail" });
        }
    };

    try {
        await doDownload(useCookies);
    } catch (e) {
        const cleanMsg = extractYtDlpError(e);
        const shouldRetryUpdate = /403|Forbidden|update|Sign in|login required|unable to extract/i.test(cleanMsg);

        if (useCookies && fs.existsSync(cookiesPath)) {
            try {
                await doDownload(false);
                return;
            } catch (noCookieErr) {
                e = noCookieErr;
            }
        }

        if (shouldRetryUpdate || /403|Forbidden|update|Sign in|login required|unable to extract/i.test(extractYtDlpError(e))) {
            try {
                const updated = await maybeUpdateYtDlp();
                if (updated) {
                    await sock.sendMessage(sender, { text: "🛡️ Extractor updated! Retrying..." });
                }
                await doDownload(useCookies);
                return;
            } catch (err2) {
                await sock.sendMessage(sender, { text: "❌ Final retry failed: " + extractYtDlpError(err2) });
                return;
            }
        }
        await sock.sendMessage(sender, { text: "❌ Download Error: " + extractYtDlpError(e) });
    } finally { 
        if (fs.existsSync(dlDir)) {
            try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (err) {}
        }
    }
}

module.exports = {
    setSocket: function(sock) {
        activeSock = sock;
    },
    handle: async function(sock, m) {
        activeSock = sock;
        const msg = m.messages[0];
        if (!msg || !msg.message) return;

        // Extract message text across all Baileys types (standard, ephemeral/disappearing, view-once, captioned media)
        const rawMsg = msg.message;
        const innerMsg = rawMsg.ephemeralMessage?.message || 
                         rawMsg.viewOnceMessage?.message || 
                         rawMsg.viewOnceMessageV2?.message || 
                         rawMsg.documentWithCaptionMessage?.message || 
                         rawMsg;

        const text = innerMsg.conversation || 
                     innerMsg.extendedTextMessage?.text || 
                     innerMsg.imageMessage?.caption || 
                     innerMsg.videoMessage?.caption || 
                     "";

        const sender = msg.key.remoteJid;
        const fromMe = msg.key.fromMe;
        if (!text) return;

        const pushName = msg.pushName || "User";
        const senderLabel = `[User: ${pushName}]`;

        let logs = db.groupLogs.get(sender) || [];
        logs.push(`${senderLabel}: ${text}`);
        if(logs.length > 50) logs.shift();
        db.groupLogs.set(sender, logs);

        const isReply = !!innerMsg.extendedTextMessage?.contextInfo?.stanzaId;
        if (isReply) {
            const repliedMsgId = innerMsg.extendedTextMessage.contextInfo.stanzaId;
            if (pendingDownloads.has(repliedMsgId)) {
                const state = pendingDownloads.get(repliedMsgId);
                const choice = parseInt(text.trim());
                if (!isNaN(choice) && choice > 0 && choice <= state.heights.length) {
                    const selectedHeight = state.heights[choice - 1];
                    pendingDownloads.delete(repliedMsgId);
                    await sock.sendMessage(sender, { text: `✅ Selected ${selectedHeight}p. Starting download...` });
                    executeDownload(state.url, selectedHeight, sender, sock, state.useCookies);
                    return;
                } else if (!isNaN(choice)) {
                    await sock.sendMessage(sender, { text: "❌ Invalid choice. Please reply with a valid number from the list." });
                    return;
                }
            }
        }


        if (text === '.vitals') {
            await sock.sendMessage(sender, { text: "🩺 Running diagnostics..." });
            await sock.sendMessage(sender, { text: systemVitals.getHealthStats(__dirname) });
            return;
        }

        const trimmedText = text.trim();
        if (trimmedText.toLowerCase() === '.pull' || trimmedText.toLowerCase().startsWith('.pull ')) {
            console.log(`📡 [PULL COMMAND] Triggered by ${sender}`);

            // Find project repository directory (.git location)
            const homeDir = os.homedir ? os.homedir() : '';
            const candidateDirs = [
                __dirname,
                process.cwd(),
                path.join(homeDir, 'my-bot'),
                path.join(homeDir, 'whatsapp-bot'),
                '/root/my-bot',
                '/home/ubuntu/my-bot'
            ];

            let repoDir = __dirname;
            for (const cDir of candidateDirs) {
                if (cDir && fs.existsSync(path.join(cDir, '.git'))) {
                    repoDir = cDir;
                    break;
                }
            }

            await sock.sendMessage(sender, { 
                text: `🔄 *[Step 1/3] Git Pull Initiated*\n📁 *Directory:* \`${repoDir}\`\n⏳ Fetching updates from GitHub...` 
            });

            // 1. Run git pull safely
            await runShellCommand('git stash', repoDir); // stash uncommitted changes like package-lock.json
            const gitRes = await runShellCommand('git pull origin main', repoDir);
            let gitOutput = gitRes.stdout || gitRes.stderr || (gitRes.success ? "Already up to date." : "No output returned.");

            if (gitOutput.includes('Already up to date')) {
                // Since the AI agent commits directly on the server, .pull will often be already up to date.
                // Fetch the latest commit info to show the user what changes are currently active.
                const logRes = await runShellCommand('git log -1 --stat', repoDir);
                if (logRes.success) {
                    gitOutput = "Already up to date. Latest applied changes:\n\n" + logRes.stdout.trim();
                }
            }

            if (!gitRes.success) {
                console.error("❌ Git Pull Failed:", gitRes.error);
                await sock.sendMessage(sender, { 
                    text: `❌ *[Step 1/3] Git Pull Failed!*\n\n*Terminal Output:*\n\`\`\`\n${gitOutput}\n\`\`\`\n\n*Error details:* ${gitRes.error}` 
                });
                return;
            }

            await sock.sendMessage(sender, { 
                text: `📥 *[Step 1/3] Git Pull Output:*\n\`\`\`\n${gitOutput}\n\`\`\`\n\n🔄 *[Step 2/3] Running \`npm install\`...*` 
            });

            // 2. Run npm install
            const npmRes = await runShellCommand('npm install --no-audit --no-fund', repoDir);
            const npmOutput = (npmRes.stdout || npmRes.stderr || "Dependencies up to date.").slice(-400);

            if (!npmRes.success) {
                await sock.sendMessage(sender, { 
                    text: `⚠️ *[Step 2/3] npm install warning:*\n\`\`\`\n${npmOutput}\n\`\`\`\nProceeding to restart PM2...` 
                });
            } else {
                await sock.sendMessage(sender, { 
                    text: `📦 *[Step 2/3] Dependencies Output:*\n\`\`\`\n${npmOutput}\n\`\`\`\n\n🔄 *[Step 3/3] Restarting PM2 Services (\`pm2 restart all\`)...*` 
                });
            }

            // 3. Restart PM2 services
            setTimeout(async () => {
                const pm2Res = await runShellCommand('pm2 restart all', repoDir);
                if (!pm2Res.success) {
                    runShellCommand('npx pm2 restart all', repoDir);
                }
            }, 1500);
            return;
        }
	
	// new block for bot 2 starts here

	if (text.startsWith('.bot2 ')) {
            const parts = text.split(' ');
            const subCommand = parts[1];

            const outboxDir = path.join(__dirname, 'bot2_outbox');
            if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir);

	    // 🛑 FIXED: Clear Chat Command (e.g., .bot2 clear 9891534527)
            if (subCommand === 'clear') {
                const clearTarget = parts[2];
                if (!/^\d{10}$/.test(clearTarget)) {
                    return sock.sendMessage(sender, { text: "❌ Invalid format. Use: .bot2 clear 9891534527" });
                }
                
                const targetNumber = "91" + clearTarget;
                const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
                
                // Set task type to 'clear'
                fs.writeFileSync(taskFile, JSON.stringify({ type: 'clear', number: targetNumber }));

                await sock.sendMessage(sender, { text: `🧹 Queued! Account 2 is clearing the chat for ${targetNumber} from the WhatsApp App ("Delete for me"). Your server logs remain untouched.` });
                return;
            }

	    // 🛑 NEW: Block / Unblock Commands (e.g., .bot2 block 9891534527)
            if (subCommand === 'block' || subCommand === 'unblock') {
                const targetAction = parts[2];
                if (!/^\d{10}$/.test(targetAction)) {
                    return sock.sendMessage(sender, { text: `❌ Invalid format. Use: .bot2 ${subCommand} 9891534527` });
                }
                
                const targetNumber = "91" + targetAction;
                const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
                
                // Set task type to 'block' or 'unblock'
                fs.writeFileSync(taskFile, JSON.stringify({ type: subCommand, number: targetNumber }));

                const statusIcon = subCommand === 'block' ? "🚫" : "✅";
                await sock.sendMessage(sender, { text: `${statusIcon} Queued! Account 2 is executing a network request to ${subCommand} ${targetNumber}.` });
                return;
            }

            // 🛑 EXISTING: Send Message Command (e.g., .bot2 9891532527 Hello)
            if (/^\d{10}$/.test(subCommand)) {
                const targetNumber = "91" + subCommand;
                const messageToSend = parts.slice(2).join(' ');

                if (!messageToSend) {
                    return sock.sendMessage(sender, { text: "❌ Please provide a message to send." });
                }

                const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
                
                // Set task type to 'send'
                fs.writeFileSync(taskFile, JSON.stringify({ type: 'send', number: targetNumber, text: messageToSend }));

                await sock.sendMessage(sender, { text: `✅ Queued! Account 2 is securely transmitting your message to ${targetNumber}.` });
                return;
            }

            // 🛑 EXISTING: Logs Command (e.g., .bot2 logs 3006)
            if (subCommand === 'logs') {
                let inputDate = parts[2]; 
                let targetDate = "";

                const formatter = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
                const nowIST = new Date();
                const dParts = formatter.formatToParts(nowIST);
                
                const currentDay = dParts.find(p => p.type === 'day').value;
                const currentMonth = dParts.find(p => p.type === 'month').value;
                const currentYear = parseInt(dParts.find(p => p.type === 'year').value, 10);

                if (inputDate && inputDate.length === 4) {
                    const day = inputDate.slice(0, 2);
                    const month = inputDate.slice(2, 4);
                    
                    let targetYear = currentYear;
                    if (parseInt(month, 10) > parseInt(currentMonth, 10) || (month === currentMonth && parseInt(day, 10) > parseInt(currentDay, 10))) {
                        targetYear = currentYear - 1; 
                    }
                    targetDate = `${day}-${month}-${targetYear}`;
                } else {
                    targetDate = `${currentDay}-${currentMonth}-${currentYear}`;
                }

                const logFile = path.join(__dirname, 'bot2_logs', `${targetDate}.json`);

                if (!fs.existsSync(logFile)) {
                    return sock.sendMessage(sender, { text: `📭 No activity recorded for Account 2 on ${targetDate}.` });
                }

                try {
                    const logs = JSON.parse(fs.readFileSync(logFile));
                    if (logs.length === 0) return sock.sendMessage(sender, { text: `📭 Logs for ${targetDate} are empty.` });

                    const groupedLogs = {};
                    const nameDirectory = {}; 

                    logs.forEach(log => {
                        const number = log.contact;
                        if (!groupedLogs[number]) groupedLogs[number] = [];
                        groupedLogs[number].push(log);
                        
                        if (log.contactName && log.contactName !== "Unknown Contact") {
                            nameDirectory[number] = log.contactName;
                        }
                    });

                    await sock.sendMessage(sender, { text: `📅 *Account 2 Logs | ${targetDate}*\n_Sending individual chat logs..._` });

                    for (const [number, msgs] of Object.entries(groupedLogs)) {
                        const displayName = nameDirectory[number] || "Unknown Contact";
                        let replyText = `*👤 ${displayName} (${number})*\n\n`;
                        
                        msgs.sort((a, b) => a.timestamp - b.timestamp);
                        
                        msgs.forEach(m => {
                            const directionTag = m.direction === "Sent" ? "📤 [Sent]" : "📥 [Received]";
                            replyText += `${directionTag} [${m.time}] : ${m.message}\n`;
                        });

                        await sock.sendMessage(sender, { text: replyText.trim() });
                        await delay(1000); 
                    }
                } catch (e) {
                    await sock.sendMessage(sender, { text: "❌ Error reading Bot2 logs." });
                }
                return;
            }
        }

	// new block for bot 2 ends here	

	// 🟢 NEW BLOCK FOR BOT 3 STARTS HERE 🟢
       if (text.startsWith('.bot3 ')) {
           const parts = text.split(' ');
           const subCommand = parts[1];

           const outboxDir = path.join(__dirname, 'bot3_outbox');
           if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir);

           // 🛑 Clear Chat Command (e.g., .bot3 clear 9891534527)
           if (subCommand === 'clear') {
               const clearTarget = parts[2];
               if (!/^\d{10}$/.test(clearTarget)) {
                   return sock.sendMessage(sender, { text: "❌ Invalid format. Use: .bot3 clear 9891534527" });
               }
               const targetNumber = "91" + clearTarget;
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: 'clear', number: targetNumber }));
               await sock.sendMessage(sender, { text: `🧹 Queued! Account 3 is clearing the chat for ${targetNumber}.` });
               return;
           }

           // 🛑 Block / Unblock Commands (e.g., .bot3 block 9891534527)
           if (subCommand === 'block' || subCommand === 'unblock') {
               const targetAction = parts[2];
               if (!/^\d{10}$/.test(targetAction)) {
                   return sock.sendMessage(sender, { text: `❌ Invalid format. Use: .bot3 ${subCommand} 9891534527` });
               }
               const targetNumber = "91" + targetAction;
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: subCommand, number: targetNumber }));
               const statusIcon = subCommand === 'block' ? "🚫" : "✅";
               await sock.sendMessage(sender, { text: `${statusIcon} Queued! Account 3 is executing a network request to ${subCommand} ${targetNumber}.` });
               return;
           }

           // 🛑 Send Message Command (e.g., .bot3 9891532527 Hello)
           if (/^\d{10}$/.test(subCommand)) {
               const targetNumber = "91" + subCommand;
               const messageToSend = parts.slice(2).join(' ');
               if (!messageToSend) {
                   return sock.sendMessage(sender, { text: "❌ Please provide a message to send." });
               }
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: 'send', number: targetNumber, text: messageToSend }));
               await sock.sendMessage(sender, { text: `✅ Queued! Account 3 is securely transmitting your message to ${targetNumber}.` });
               return;
           }

           // 🛑 Logs Command (e.g., .bot3 logs 3006)
           if (subCommand === 'logs') {
               let inputDate = parts[2]; 
               let targetDate = "";

               const formatter = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
               const nowIST = new Date();
               const dParts = formatter.formatToParts(nowIST);
               
               const currentDay = dParts.find(p => p.type === 'day').value;
               const currentMonth = dParts.find(p => p.type === 'month').value;
               const currentYear = parseInt(dParts.find(p => p.type === 'year').value, 10);

               if (inputDate && inputDate.length === 4) {
                   const day = inputDate.slice(0, 2);
                   const month = inputDate.slice(2, 4);
                   let targetYear = currentYear;
                   if (parseInt(month, 10) > parseInt(currentMonth, 10) || (month === currentMonth && parseInt(day, 10) > parseInt(currentDay, 10))) {
                       targetYear = currentYear - 1; 
                   }
                   targetDate = `${day}-${month}-${targetYear}`;
               } else {
                   targetDate = `${currentDay}-${currentMonth}-${currentYear}`;
               }

               const logFile = path.join(__dirname, 'bot3_logs', `${targetDate}.json`);

               if (!fs.existsSync(logFile)) {
                   return sock.sendMessage(sender, { text: `📭 No activity recorded for Account 3 on ${targetDate}.` });
               }

               try {
                   const logs = JSON.parse(fs.readFileSync(logFile));
                   if (logs.length === 0) return sock.sendMessage(sender, { text: `📭 Logs for Account 3 on ${targetDate} are empty.` });

                   const groupedLogs = {};
                   const nameDirectory = {}; 

                   logs.forEach(log => {
                       const number = log.contact;
                       if (!groupedLogs[number]) groupedLogs[number] = [];
                       groupedLogs[number].push(log);
                       if (log.contactName && log.contactName !== "Unknown Contact") {
                           nameDirectory[number] = log.contactName;
                       }
                   });

                   await sock.sendMessage(sender, { text: `📅 *Account 3 Logs | ${targetDate}*\n_Sending individual chat logs..._` });

                   for (const [number, msgs] of Object.entries(groupedLogs)) {
                       const displayName = nameDirectory[number] || "Unknown Contact";
                       let replyText = `*👤 ${displayName} (${number})*\n\n`;
                       msgs.sort((a, b) => a.timestamp - b.timestamp);
                       msgs.forEach(m => {
                           const directionTag = m.direction === "Sent" ? "📤 [Sent]" : "📥 [Received]";
                           replyText += `${directionTag} [${m.time}] : ${m.message}\n`;
                       });
                       await sock.sendMessage(sender, { text: replyText.trim() });
                       await delay(1000); 
                   }
               } catch (e) {
                   await sock.sendMessage(sender, { text: "❌ Error reading Bot 3 logs." });
               }
               return;
           }
       }
       // 🟢 NEW BLOCK FOR BOT 3 ENDS HERE 🟢


       if (text.startsWith('.bot4 ')) {
           const parts = text.split(' ');
           const subCommand = parts[1];

           const outboxDir = path.join(__dirname, 'bot4_outbox');
           if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir);

           // 🛑 Clear Chat Command (e.g., .bot4 clear 9891534527)
           if (subCommand === 'clear') {
               const clearTarget = parts[2];
               if (!/^\d{10}$/.test(clearTarget)) {
                   return sock.sendMessage(sender, { text: "❌ Invalid format. Use: .bot4 clear 9891534527" });
               }
               const targetNumber = "91" + clearTarget;
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: 'clear', number: targetNumber }));
               await sock.sendMessage(sender, { text: `🧹 Queued! Account 4 is clearing the chat for ${targetNumber}.` });
               return;
           }

           // 🛑 Block / Unblock Commands (e.g., .bot4 block 9891534527)
           if (subCommand === 'block' || subCommand === 'unblock') {
               const targetAction = parts[2];
               if (!/^\d{10}$/.test(targetAction)) {
                   return sock.sendMessage(sender, { text: `❌ Invalid format. Use: .bot4 ${subCommand} 9891534527` });
               }
               const targetNumber = "91" + targetAction;
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: subCommand, number: targetNumber }));
               const statusIcon = subCommand === 'block' ? "🚫" : "✅";
               await sock.sendMessage(sender, { text: `${statusIcon} Queued! Account 4 is executing a network request to ${subCommand} ${targetNumber}.` });
               return;
           }

           // 🛑 Send Message Command (e.g., .bot4 9891532527 Hello)
           if (/^\d{10}$/.test(subCommand)) {
               const targetNumber = "91" + subCommand;
               const messageToSend = parts.slice(2).join(' ');
               if (!messageToSend) {
                   return sock.sendMessage(sender, { text: "❌ Please provide a message to send." });
               }
               const taskFile = path.join(outboxDir, `task_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`);
               fs.writeFileSync(taskFile, JSON.stringify({ type: 'send', number: targetNumber, text: messageToSend }));
               await sock.sendMessage(sender, { text: `✅ Queued! Account 4 is securely transmitting your message to ${targetNumber}.` });
               return;
           }

           // 🛑 Logs Command (e.g., .bot4 logs 3006)
           if (subCommand === 'logs') {
               let inputDate = parts[2]; 
               let targetDate = "";

               const formatter = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
               const nowIST = new Date();
               const dParts = formatter.formatToParts(nowIST);
               
               const currentDay = dParts.find(p => p.type === 'day').value;
               const currentMonth = dParts.find(p => p.type === 'month').value;
               const currentYear = parseInt(dParts.find(p => p.type === 'year').value, 10);

               if (inputDate && inputDate.length === 4) {
                   const day = inputDate.slice(0, 2);
                   const month = inputDate.slice(2, 4);
                   let targetYear = currentYear;
                   if (parseInt(month, 10) > parseInt(currentMonth, 10) || (month === currentMonth && parseInt(day, 10) > parseInt(currentDay, 10))) {
                       targetYear = currentYear - 1; 
                   }
                   targetDate = `${day}-${month}-${targetYear}`;
               } else {
                   targetDate = `${currentDay}-${currentMonth}-${currentYear}`;
               }

               const logFile = path.join(__dirname, 'bot4_logs', `${targetDate}.json`);

               if (!fs.existsSync(logFile)) {
                   return sock.sendMessage(sender, { text: `📭 No activity recorded for Account 4 on ${targetDate}.` });
               }

               try {
                   const logs = JSON.parse(fs.readFileSync(logFile));
                   if (logs.length === 0) return sock.sendMessage(sender, { text: `📭 Logs for Account 4 on ${targetDate} are empty.` });

                   const groupedLogs = {};
                   const nameDirectory = {}; 

                   logs.forEach(log => {
                       const number = log.contact;
                       if (!groupedLogs[number]) groupedLogs[number] = [];
                       groupedLogs[number].push(log);
                       if (log.contactName && log.contactName !== "Unknown Contact") {
                           nameDirectory[number] = log.contactName;
                       }
                   });

                   await sock.sendMessage(sender, { text: `📅 *Account 4 Logs | ${targetDate}*\n_Sending individual chat logs..._` });

                   for (const [number, msgs] of Object.entries(groupedLogs)) {
                       const displayName = nameDirectory[number] || "Unknown Contact";
                       let replyText = `*👤 ${displayName} (${number})*\n\n`;
                       msgs.sort((a, b) => a.timestamp - b.timestamp);
                       msgs.forEach(m => {
                           const directionTag = m.direction === "Sent" ? "📤 [Sent]" : "📥 [Received]";
                           replyText += `${directionTag} [${m.time}] : ${m.message}\n`;
                       });
                       await sock.sendMessage(sender, { text: replyText.trim() });
                       await delay(1000); 
                   }
               } catch (e) {
                   await sock.sendMessage(sender, { text: "❌ Error reading Bot 4 logs." });
               }
               return;
           }

           // 📶 Online Presence Logs (.bot4 ologs OR .bot4 ologs 1008)
           if (subCommand === 'ologs') {
               let inputDate4 = parts[2];
               let targetDate4 = '';
               const fmtO = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
               const nowO = new Date();
               const dpO = fmtO.formatToParts(nowO);
               const cdO = dpO.find(p => p.type === 'day').value;
               const cmO = dpO.find(p => p.type === 'month').value;
               const cyO = parseInt(dpO.find(p => p.type === 'year').value, 10);
               if (inputDate4 && inputDate4.length === 4) {
                   const dd = inputDate4.slice(0, 2);
                   const mm = inputDate4.slice(2, 4);
                   let yr = cyO;
                   if (parseInt(mm, 10) > parseInt(cmO, 10) || (mm === cmO && parseInt(dd, 10) > parseInt(cdO, 10))) yr = cyO - 1;
                   targetDate4 = dd + '-' + mm + '-' + yr;
               } else {
                   targetDate4 = cdO + '-' + cmO + '-' + cyO;
               }
               const ologFile = path.join(__dirname, 'bot4_ologs', targetDate4 + '.json');
               if (!fs.existsSync(ologFile)) {
                   return sock.sendMessage(sender, { text: '⚠️ No online activity recorded for +917054406788 on ' + targetDate4 + '.' });
               }
               try {
                   const spans = JSON.parse(fs.readFileSync(ologFile));
                   if (!spans || spans.length === 0) return sock.sendMessage(sender, { text: '⚠️ Online logs for +917054406788 on ' + targetDate4 + ' are empty.' });
                   const totalMs = spans.reduce((sum, s) => sum + (s.toMs - s.fromMs), 0);
                   const totalMin = Math.floor(totalMs / 60000);
                   const totalSec = Math.round((totalMs % 60000) / 1000);
                   const totalStr = totalMin > 0 ? (totalMin + 'm ' + totalSec + 's') : (totalSec + 's');
                   let replyText = '📊 *Online Log — +917054406788*\n📅 *Date: ' + targetDate4 + '*\n🕐 *Total Online: ' + totalStr + '*\n' + '─'.repeat(28) + '\n\n';
                   spans.forEach((s, i) => { replyText += (i+1) + '. 🟢 ' + s.from + '  →  🔴 ' + s.to + '\n    ⏱ Duration: ' + s.duration + '\n'; });
                   await sock.sendMessage(sender, { text: replyText.trim() });
               } catch (e) {
                   await sock.sendMessage(sender, { text: '❌ Error reading online logs.' });
               }
               return;
           }


           
       }
       // 🟢 NEW BLOCK FOR BOT 3 ENDS HERE 🟢

        if (text === '.busy on' || text === '.sleep') {
            db.isBusy = true;
            await sock.sendMessage(sender, { text: "💤 Busy Mode ON." });
            return;
        }

        if (text === '.wake') {
            db.isBusy = false;
            await sock.sendMessage(sender, { text: "☀️ Busy Mode OFF." });
            if (db.busyBuffer.size > 0) {
                let allChats = "";
                db.busyBuffer.forEach((msgs, person) => { allChats += `\n--- ${person} ---\n${msgs.join("\n")}\n`; });
                await sock.sendMessage(sender, { text: "📝 Generating Summary..." });
                try {
                    const res = await groq.chat.completions.create({
                        messages: [{ role: "user", content: `Summarize who messaged Pranjal and why:\n${allChats}` }],
                        model: "qwen/qwen3.8-27b", max_tokens: 300
                    });
                    await sock.sendMessage(sender, { text: "📋 *Summary:*\n" + res.choices[0]?.message?.content });
                } catch(e) {}
                db.busyBuffer.clear();
            } else { await sock.sendMessage(sender, { text: "📭 No messages missed." }); }
            return;
        }

        if (text.startsWith('.setrole ')) {
            const parts = text.split(' ');
            const isReply = !!msg.message.extendedTextMessage?.contextInfo?.participant;
            const mentionedJid = isReply ? msg.message.extendedTextMessage.contextInfo.participant : (parts[1] ? parts[1].replace('@', '') + '@s.whatsapp.net' : null);
            const role = isReply ? parts.slice(1).join(' ').toLowerCase() : parts.slice(2).join(' ').toLowerCase();

            if (!mentionedJid || !role) return sock.sendMessage(sender, { text: "❌ Usage error." });
            db.contactRoles[mentionedJid] = role;
            db.saveContacts();
            await sock.sendMessage(sender, { text: `✅ Role Set: ${role}` });
            return;
        }

        if (db.isBusy && !fromMe && !text.startsWith('.')) {
            if (sender.endsWith('@g.us')) {
                const mentions = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
                const myJid = sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : '';
                if (!mentions.includes(myJid)) return;
            }
            const role = db.contactRoles[sender] || 'default';
            let systemPrompt = `You are Pranjal's AI. Context: ${role}. Be polite.`;
            if (role.includes('girlfriend') || role.includes('rashi')) systemPrompt = `You are Pranjal's loving boyfriend (AI). Reply to Rashi affectionately.`;
            else if (role.includes('bestie')) systemPrompt = `You are Pranjal (AI). Roast your best friend.`;

            await sock.sendPresenceUpdate('composing', sender);
            try {
                const recentContext = logs.slice(-5).join("\n");
                const res = await groq.chat.completions.create({
                    messages: [
                        { role: "system", content: systemPrompt + `\nContext:\n${recentContext}` },
                        { role: "user", content: text }
                    ],
                    model: "qwen/qwen3.8-27b", max_tokens: 300
                });
                const reply = res.choices[0]?.message?.content || "Busy right now.";

                await delay(2000);
                await sock.sendMessage(sender, { text: reply });

                let bLog = db.busyBuffer.get(pushName) || [];
                bLog.push(`User: ${text}`); bLog.push(`Bot: ${reply}`);
                db.busyBuffer.set(pushName, bLog);
            } catch(e) {}
            await sock.sendPresenceUpdate('paused', sender);
            return;
        }

        if (text.startsWith('.remember ')) {
            db.permanentMemory.push(text.slice(10));
            db.saveMemory();
            await sock.sendMessage(sender, { text: "🧠 Memory Saved!" });
            return;
        }

        if (text === '.memories') {
            if (db.permanentMemory.length === 0) return sock.sendMessage(sender, { text: "🧠 No memories." });
            await sock.sendMessage(sender, { text: "🧠 *Memories:*\n\n" + db.permanentMemory.map((m, i) => `*${i + 1}.* ${m}`).join("\n") });
            return;
        }

        if (text.startsWith('.forget ')) {
            const num = parseInt(text.split(' ')[1]);
            if (!isNaN(num) && num > 0 && num <= db.permanentMemory.length) {
                const removed = db.permanentMemory.splice(num - 1, 1);
                db.saveMemory();
                await sock.sendMessage(sender, { text: `🗑️ Deleted: "${removed}"` });
            }
            return;
        }

        if (text === '.forgetall') {
            db.permanentMemory = [];
            db.saveMemory();
            await sock.sendMessage(sender, { text: "💥 All erased." });
            return;
        }

        if (text.startsWith('.summarize')) {
            const chatLog = db.groupLogs.get(sender) || [];
            if(chatLog.length === 0) return sock.sendMessage(sender, { text: "❌ No logs." });
            await sock.sendMessage(sender, { text: "📝 Summarizing..." });
            try {
                const res = await groq.chat.completions.create({
                    messages: [{ role: "user", content: "Summarize:\n" + chatLog.join("\n") }],
                    model: "qwen/qwen3.8-27b", max_tokens: 300
                });
                await sock.sendMessage(sender, { text: res.choices[0]?.message?.content });
            } catch(e) {}
            return;
        }

        if (text === '!ping') return sock.sendMessage(sender, { text: "pong 🏓" });

        if (text.startsWith('.save')) {
            const parts = text.split(/\s+/);
            const url = parts[1];

            if (!url) return sock.sendMessage(sender, { text: "❌ Invalid URL. Usage: .save <url>" });

            await sock.sendMessage(sender, { text: "🔍 Fetching available qualities..." });
            
            try {
                const hasCookiesFile = fs.existsSync(path.join(__dirname, 'cookies.txt'));
                let usedCookies = hasCookiesFile;
                let data;
                try {
                    data = await fetchMediaInfo(url, usedCookies);
                } catch (firstErr) {
                    if (usedCookies) {
                        try {
                            usedCookies = false;
                            data = await fetchMediaInfo(url, false);
                        } catch (noCookieErr) {
                            const updated = await maybeUpdateYtDlp().catch(() => false);
                            if (!updated) throw noCookieErr;
                            try {
                                usedCookies = hasCookiesFile;
                                data = await fetchMediaInfo(url, usedCookies);
                            } catch (retryCookieErr) {
                                if (!hasCookiesFile) throw retryCookieErr;
                                usedCookies = false;
                                data = await fetchMediaInfo(url, false);
                            }
                        }
                    } else {
                        const updated = await maybeUpdateYtDlp().catch(() => false);
                        if (!updated) throw firstErr;
                        data = await fetchMediaInfo(url, false);
                    }
                }

                let heights = [];
                if (data && data.formats) {
                    heights = [...new Set(data.formats.filter(f => f.vcodec !== 'none' && f.height).map(f => f.height))].sort((a,b) => b-a);
                }
                
                if (heights.length <= 1) {
                    // Only one or zero specific heights found, just download best
                    await sock.sendMessage(sender, { text: "ℹ️ Only one optimal quality found. Downloading..." });
                    return executeDownload(url, null, sender, sock, usedCookies);
                }

                // Multiple choices!
                let promptText = "🎥 *Available Qualities:*\n\n";
                heights.forEach((h, i) => {
                    promptText += `*${i+1}.* ${h}p\n`;
                });
                promptText += "\n_Reply to this message with the number to download._";
                
                const promptMsg = await sock.sendMessage(sender, { text: promptText });
                
                pendingDownloads.set(promptMsg.key.id, { url, heights, sender, useCookies: usedCookies });
                
                // Clear state after 5 mins to prevent memory leak
                setTimeout(() => {
                    if (pendingDownloads.has(promptMsg.key.id)) pendingDownloads.delete(promptMsg.key.id);
                }, 5 * 60 * 1000);
            } catch (e) {
                await sock.sendMessage(sender, { text: "❌ Error fetching qualities: " + extractYtDlpError(e) });
            }
            return;
        }

        if (text.startsWith('.ai ')) {
            await sock.sendPresenceUpdate('composing', sender);
            try {
                let history = db.chatHistory.get(sender) || [];
                const mem = db.permanentMemory.length > 0 ? "MEMORIES:\n" + db.permanentMemory.join("\n") : "";
                const ctx = logs.length > 0 ? "RECENT CHAT:\n" + logs.join("\n") : "";
                const systemPrompt = `You are Pranjal's assistant. Rashi is his girlfriend.\n${mem}\n\n${ctx}`;

                const messages = [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: `${senderLabel} says: ${text.slice(4)}` }];

                const res = await groq.chat.completions.create({
                    messages: messages,
                    model: "qwen/qwen3.8-27b", max_tokens: 300
                });
                const response = res.choices[0]?.message?.content || "Error generating response.";

                history.push({ role: "user", content: `${senderLabel} says: ${text.slice(4)}` });
                history.push({ role: "assistant", content: response });
                db.chatHistory.set(sender, history);

                await sock.sendMessage(sender, { text: response });
            } catch(e) { await sock.sendMessage(sender, { text: "❌ " + e.message }); }
            await sock.sendPresenceUpdate('paused', sender);
        }

        if (text.startsWith('.solve ') || text.startsWith('.solve3 ')) {
             await sock.sendMessage(sender, { text: "⏳ This service is not currently available. Please try again later." });
             return;
        }

        if (text === '.clear') { db.chatHistory.delete(sender); db.groupLogs.delete(sender); await sock.sendMessage(sender, { text: "🧹 Cleared" }); }
    }
};
