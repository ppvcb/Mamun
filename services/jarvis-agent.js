const crypto = require('crypto');
const os = require('os');
const { GoogleGenAI, Modality, Type } = require('@google/genai');
const { WebSocketServer } = require('ws');
const db = require('../db');
const livestreamBridge = require('./livestream-bridge');

const ALLOWED_TEXT_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
const ALLOWED_VOICES = new Set(['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir']);

function getGeminiApiKey() {
    return process.env.GEMINI_API_KEY || '';
}

function createGeminiClient() {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
        const err = new Error('GEMINI_API_KEY is not configured in environment secrets.');
        err.statusCode = 400;
        throw err;
    }
    return new GoogleGenAI({
        apiKey,
        httpOptions: {
            headers: {
                'User-Agent': 'aistudio-build'
            }
        }
    });
}

function getDefaultAgent() {
    return {
        id: 'jarvis-core',
        name: 'J.A.R.V.I.S.',
        role: 'Master Automation & System Commander',
        icon: 'fa-microchip',
        accent: '#38bdf8',
        model: 'gemini-4-hydrogen',
        voice: 'Zephyr',
        language: 'auto',
        systemPrompt: 'You are J.A.R.V.I.S., an intelligent, concise, loyal executive AI commander controlling the Auto Verify Telegram Bot & Web Suite. Understand both Bengali (Bangla) and English fluently, reply in the user\'s language, analyze attached screenshots/images accurately, and always use your software tools when asked to inspect stats, manage users, process deposits/verifications, send broadcasts, control groups/livestreams, adjust settings, or navigate admin pages. Confirm every completed action clearly.',
        permissions: {
            users: true,
            finance: true,
            broadcast: true,
            groups: true,
            settings: true
        },
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
}

function ensureAgentStore() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!Array.isArray(db.data.adminSettings.aiAgents) || db.data.adminSettings.aiAgents.length === 0) {
        const def = getDefaultAgent();
        db.data.adminSettings.aiAgents = [def];
        db.data.adminSettings.activeAgentId = def.id;
        db.save(true);
    }
    if (!db.data.adminSettings.activeAgentId) {
        db.data.adminSettings.activeAgentId = db.data.adminSettings.aiAgents[0].id;
        db.save(true);
    }
    return db.data.adminSettings;
}

function listAgents() {
    const store = ensureAgentStore();
    return {
        agents: store.aiAgents,
        activeAgentId: store.activeAgentId,
        geminiConfigured: Boolean(getGeminiApiKey())
    };
}

function getAgentById(agentId) {
    const store = ensureAgentStore();
    const targetId = agentId || store.activeAgentId;
    return store.aiAgents.find(a => a.id === targetId) || store.aiAgents[0];
}

function saveAgent(payload) {
    const store = ensureAgentStore();
    const cleanId = payload.id && String(payload.id).trim()
        ? String(payload.id).trim().replace(/[^a-zA-Z0-9_-]/g, '')
        : 'agent-' + Date.now();
    const model = ALLOWED_TEXT_MODELS.has(payload.model) ? payload.model : 'gemini-4-hydrogen';
    const voice = ALLOWED_VOICES.has(payload.voice) ? payload.voice : 'Zephyr';

    const existingIdx = store.aiAgents.findIndex(a => a.id === cleanId);
    const existing = existingIdx >= 0 ? store.aiAgents[existingIdx] : getDefaultAgent();

    const agent = {
        id: cleanId,
        name: String(payload.name || existing.name || 'AI Agent').trim().slice(0, 60),
        role: String(payload.role || existing.role || 'Automation Assistant').trim().slice(0, 100),
        icon: String(payload.icon || existing.icon || 'fa-microchip').replace(/[^a-zA-Z0-9_-]/g, ''),
        accent: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.accent || '')) ? payload.accent : (existing.accent || '#38bdf8'),
        model,
        voice,
        language: ['auto', 'bn', 'en'].includes(payload.language) ? payload.language : (existing.language || 'auto'),
        systemPrompt: String(payload.systemPrompt || existing.systemPrompt || '').trim().slice(0, 4000),
        permissions: {
            users: payload.permissions?.users !== false,
            finance: payload.permissions?.finance !== false,
            broadcast: payload.permissions?.broadcast !== false,
            groups: payload.permissions?.groups !== false,
            settings: payload.permissions?.settings !== false
        },
        createdAt: existing.createdAt || Date.now(),
        updatedAt: Date.now()
    };

    if (existingIdx >= 0) {
        store.aiAgents[existingIdx] = agent;
    } else {
        store.aiAgents.push(agent);
    }
    if (payload.setActive) {
        store.activeAgentId = agent.id;
    }
    db.save(true);
    return agent;
}

function setActiveAgent(agentId) {
    const store = ensureAgentStore();
    const found = store.aiAgents.find(a => a.id === agentId);
    if (!found) return null;
    store.activeAgentId = found.id;
    db.save(true);
    return found;
}

function deleteAgent(agentId) {
    const store = ensureAgentStore();
    if (store.aiAgents.length <= 1) {
        throw new Error('At least one AI agent must remain configured.');
    }
    const idx = store.aiAgents.findIndex(a => a.id === agentId);
    if (idx === -1) return false;
    store.aiAgents.splice(idx, 1);
    if (store.activeAgentId === agentId) {
        store.activeAgentId = store.aiAgents[0].id;
    }
    db.save(true);
    return true;
}

function buildToolDeclarations(agent) {
    const perms = agent.permissions || {};
    const decls = [
        {
            name: 'get_system_overview',
            description: 'Get live dashboard overview including total users, active users, pending deposits count, pending verifications count, connected groups count, bot status, and server CPU/memory/uptime.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    includeRecentUsers: { type: Type.BOOLEAN, description: 'Whether to include the 5 most recent users' }
                }
            }
        },
        {
            name: 'navigate_admin_page',
            description: 'Navigate the admin web panel to a specific page right now.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    page: {
                        type: Type.STRING,
                        description: 'Target page ID: dashboard, users, deposits, history, verifications, bothosting, livesmsbothosting, pyrogram, broadcast, groups, services, emailpool, shopmanage, smmorders, adnetworks, providers, tasks, codes, settings, ai-assistant, apikeys, costmanage, database, serverlogs, buttons, support'
                    }
                },
                required: ['page']
            }
        }
    ];

    if (perms.users !== false) {
        decls.push(
            {
                name: 'search_users',
                description: 'Search registered users by user ID, Telegram username, or first name.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        query: { type: Type.STRING, description: 'User ID, @username, or name to search' },
                        limit: { type: Type.NUMBER, description: 'Max results to return (default 10)' }
                    },
                    required: ['query']
                }
            },
            {
                name: 'manage_user',
                description: 'Update a user account: adjust tokens/gems/USD balances, ban or unban, or verify/unverify the user.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        userId: { type: Type.STRING, description: 'Telegram User ID' },
                        addTokens: { type: Type.NUMBER, description: 'Tokens to add (positive) or deduct (negative)' },
                        addGems: { type: Type.NUMBER, description: 'Gems to add (positive) or deduct (negative)' },
                        addUsd: { type: Type.NUMBER, description: 'USD to add (positive) or deduct (negative)' },
                        banned: { type: Type.BOOLEAN, description: 'Set ban state (true = ban, false = unban)' },
                        verified: { type: Type.BOOLEAN, description: 'Set verified state' }
                    },
                    required: ['userId']
                }
            }
        );
    }

    if (perms.finance !== false) {
        decls.push(
            {
                name: 'list_pending_requests',
                description: 'List pending deposits and/or pending verification requests awaiting admin review.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        kind: { type: Type.STRING, description: 'deposits, verifications, or all' }
                    }
                }
            },
            {
                name: 'action_deposit',
                description: 'Approve or reject a pending deposit by its deposit ID.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        depositId: { type: Type.STRING, description: 'Deposit ID' },
                        action: { type: Type.STRING, description: 'approve or reject' },
                        note: { type: Type.STRING, description: 'Optional reason if rejecting' }
                    },
                    required: ['depositId', 'action']
                }
            },
            {
                name: 'action_verification',
                description: 'Approve or reject a pending verification request by its verification ID.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        verificationId: { type: Type.STRING, description: 'Verification request ID' },
                        action: { type: Type.STRING, description: 'approve or reject' },
                        reason: { type: Type.STRING, description: 'Optional rejection reason' }
                    },
                    required: ['verificationId', 'action']
                }
            }
        );
    }

    if (perms.broadcast !== false) {
        decls.push({
            name: 'send_broadcast',
            description: 'Send a broadcast announcement message to Telegram bot users, group, channel, web panel, or all.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    target: { type: Type.STRING, description: 'bot, group, channel, web, or all' },
                    message: { type: Type.STRING, description: 'Broadcast message text' }
                },
                required: ['target', 'message']
            }
        });
    }

    if (perms.groups !== false) {
        decls.push(
            {
                name: 'control_groups',
                description: 'List connected groups, lock or unlock global group chat, or update group moderation toggles (antiLink, antiSpam, autoApproveJoinRequests, autoRespond, welcomeMessage, autoDeleteSystemMessages).',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'list, lock, unlock, or set_toggle' },
                        toggleKey: { type: Type.STRING, description: 'Required when action=set_toggle: antiLink, antiSpam, autoApproveJoinRequests, autoRespond, welcomeMessage, autoDeleteSystemMessages' },
                        toggleValue: { type: Type.BOOLEAN, description: 'Boolean value when action=set_toggle' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'control_livestream',
                description: 'Control the Telegram Live Stream Assistant: join, play, pause, resume, stop, or status.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'join, play, pause, resume, stop, or status' },
                        chatId: { type: Type.STRING, description: 'Optional target chat ID or @channel' },
                        url: { type: Type.STRING, description: 'Audio/YouTube URL when action=play' },
                        title: { type: Type.STRING, description: 'Optional track title' }
                    },
                    required: ['action']
                }
            }
        );
    }

    if (perms.settings !== false) {
        decls.push({
            name: 'update_settings',
            description: 'Update core application settings such as botName, maintenanceMode, or featureFlags.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    botName: { type: Type.STRING, description: 'New bot display name' },
                    maintenanceMode: { type: Type.BOOLEAN, description: 'Enable or disable maintenance mode' },
                    featureKey: { type: Type.STRING, description: 'Optional feature flag key to toggle' },
                    featureEnabled: { type: Type.BOOLEAN, description: 'Enable/disable the feature flag' }
                }
            }
        });
    }

    return decls;
}

async function executeJarvisTool(name, args = {}, agent = getDefaultAgent(), context = {}) {
    const perms = agent.permissions || {};
    const usersList = Array.isArray(db.data?.users)
        ? db.data.users
        : Object.values(db.data?.users || {});

    switch (name) {
        case 'get_system_overview': {
            const pendingDeposits = (db.data?.deposits || []).filter(d => d.status === 'pending');
            const pendingVerifications = (db.data?.verifications || []).filter(v => v.status === 'pending');
            const groups = Object.values(db.data?.groups || {});
            const now = Date.now();
            const active24h = usersList.filter(u => (now - (u.lastActive || 0)) < 86400000).length;
            const totalRevenue = (db.data?.deposits || [])
                .filter(d => d.status === 'approved')
                .reduce((acc, d) => acc + (parseFloat(d.amount) || 0), 0);

            const overview = {
                botName: db.data?.adminSettings?.botName || 'Auto Verify',
                botOnline: Boolean(global.botInstance),
                totalUsers: usersList.length,
                active24h,
                totalRevenueUsd: Number(totalRevenue.toFixed(2)),
                pendingDepositsCount: pendingDeposits.length,
                pendingVerificationsCount: pendingVerifications.length,
                connectedGroupsCount: groups.length,
                maintenanceMode: Boolean(db.data?.settings?.maintenanceMode),
                server: {
                    freeMemMb: Math.round(os.freemem() / 1024 / 1024),
                    totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
                    uptimeMinutes: Math.round(process.uptime() / 60)
                }
            };
            if (args.includeRecentUsers) {
                overview.recentUsers = usersList.slice(-5).map(u => ({
                    id: u.id,
                    username: u.username || '',
                    firstName: u.firstName || u.first_name || '',
                    tokens: u.tokens || 0,
                    gems: u.Gems || u.gems || 0,
                    usd: u.usd || 0
                }));
            }
            return { ok: true, overview };
        }

        case 'navigate_admin_page': {
            const page = String(args.page || 'dashboard').trim();
            context.navigateTo = page;
            return { ok: true, navigatedTo: page };
        }

        case 'search_users': {
            if (perms.users === false) return { ok: false, error: 'Agent lacks Users permission.' };
            const q = String(args.query || '').trim().toLowerCase();
            const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
            const matches = usersList.filter(u => {
                const id = String(u.id || '').toLowerCase();
                const uname = String(u.username || '').toLowerCase();
                const fname = String(u.firstName || u.first_name || '').toLowerCase();
                return id.includes(q) || uname.includes(q) || fname.includes(q);
            }).slice(0, limit).map(u => ({
                id: String(u.id),
                username: u.username || '',
                firstName: u.firstName || u.first_name || '',
                tokens: Number(u.tokens ?? u.balance_tokens ?? 0),
                gems: Number(u.Gems ?? u.gems ?? 0),
                usd: Number(u.usd ?? 0),
                banned: Boolean(u.banned),
                verified: Boolean(u.verified || u.adminVerified)
            }));
            return { ok: true, count: matches.length, users: matches };
        }

        case 'manage_user': {
            if (perms.users === false) return { ok: false, error: 'Agent lacks Users permission.' };
            const uid = String(args.userId || '').trim();
            const user = usersList.find(u => String(u.id) === uid);
            if (!user) return { ok: false, error: `User ${uid} not found.` };

            if (typeof args.addTokens === 'number' && !Number.isNaN(args.addTokens)) {
                const next = Math.max(0, (Number(user.tokens) || 0) + args.addTokens);
                user.tokens = next;
                user.balance_tokens = next;
            }
            if (typeof args.addGems === 'number' && !Number.isNaN(args.addGems)) {
                const nextG = Math.max(0, (Number(user.Gems ?? user.gems) || 0) + args.addGems);
                user.Gems = nextG;
                user.gems = nextG;
            }
            if (typeof args.addUsd === 'number' && !Number.isNaN(args.addUsd)) {
                user.usd = Math.max(0, Number(((Number(user.usd) || 0) + args.addUsd).toFixed(4)));
            }
            if (typeof args.banned === 'boolean') {
                user.banned = args.banned;
            }
            if (typeof args.verified === 'boolean') {
                user.verified = args.verified;
                user.adminVerified = args.verified;
            }
            db.save(true);
            return {
                ok: true,
                user: {
                    id: String(user.id),
                    tokens: user.tokens || 0,
                    gems: user.Gems || user.gems || 0,
                    usd: user.usd || 0,
                    banned: Boolean(user.banned),
                    verified: Boolean(user.verified)
                }
            };
        }

        case 'list_pending_requests': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const kind = String(args.kind || 'all').toLowerCase();
            const out = {};
            if (kind === 'all' || kind === 'deposits') {
                out.pendingDeposits = (db.data?.deposits || [])
                    .filter(d => d.status === 'pending')
                    .slice(0, 20)
                    .map(d => ({ id: d.id, userId: d.userId, amount: d.amount, method: d.method, txnId: d.txnId, date: d.date }));
            }
            if (kind === 'all' || kind === 'verifications') {
                out.pendingVerifications = (db.data?.verifications || [])
                    .filter(v => v.status === 'pending')
                    .slice(0, 20)
                    .map(v => ({ id: v.id, userId: v.userId, service: v.service || v.type, target: v.target || v.email || '', date: v.date }));
            }
            return { ok: true, ...out };
        }

        case 'action_deposit': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const dep = (db.data?.deposits || []).find(d => String(d.id) === String(args.depositId));
            if (!dep) return { ok: false, error: 'Deposit not found.' };
            if (dep.status !== 'pending') return { ok: false, error: `Deposit already ${dep.status}.` };

            const act = String(args.action || '').toLowerCase();
            if (act !== 'approve' && act !== 'reject') return { ok: false, error: 'Action must be approve or reject.' };

            dep.status = act === 'approve' ? 'approved' : 'rejected';
            dep.processedAt = Date.now();
            if (args.note) dep.note = String(args.note);

            if (act === 'approve') {
                const user = usersList.find(u => String(u.id) === String(dep.userId));
                if (user) {
                    const usdAmt = parseFloat(dep.amount) || 0;
                    user.usd = Number(((Number(user.usd) || 0) + usdAmt).toFixed(4));
                    if (!Array.isArray(user.history)) user.history = [];
                    user.history.unshift({
                        type: 'deposit',
                        amount: `+$${usdAmt}`,
                        detail: `Deposit approved via ${dep.method || 'Admin'}`,
                        date: Date.now()
                    });
                }
            }
            db.save(true);
            if (global.botInstance && dep.userId) {
                const msg = act === 'approve'
                    ? `✅ Your deposit of $${dep.amount} (${dep.method}) has been approved!`
                    : `❌ Your deposit of $${dep.amount} was rejected.${args.note ? ' Reason: ' + args.note : ''}`;
                global.botInstance.sendMessage(dep.userId, msg).catch(() => {});
            }
            return { ok: true, depositId: dep.id, status: dep.status, userId: dep.userId, amount: dep.amount };
        }

        case 'action_verification': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const ver = (db.data?.verifications || []).find(v => String(v.id) === String(args.verificationId));
            if (!ver) return { ok: false, error: 'Verification not found.' };
            const act = String(args.action || '').toLowerCase();
            if (act !== 'approve' && act !== 'reject') return { ok: false, error: 'Action must be approve or reject.' };
            ver.status = act === 'approve' ? 'approved' : 'rejected';
            ver.processedAt = Date.now();
            if (args.reason) ver.reason = String(args.reason);
            db.save(true);
            return { ok: true, verificationId: ver.id, status: ver.status };
        }

        case 'send_broadcast': {
            if (perms.broadcast === false) return { ok: false, error: 'Agent lacks Broadcast permission.' };
            const message = String(args.message || '').trim();
            const target = String(args.target || 'channel').toLowerCase();
            if (!message) return { ok: false, error: 'Broadcast message cannot be empty.' };

            let sentCount = 0;
            const bot = global.botInstance;
            const apiKeys = db.data?.apiKeys || {};

            if (bot && (target === 'channel' || target === 'all') && apiKeys.requiredChannel) {
                try {
                    await bot.sendMessage(apiKeys.requiredChannel, message, { parse_mode: 'HTML' });
                    sentCount++;
                } catch (e) { /* ignore channel err */ }
            }
            if (bot && target === 'group' && apiKeys.requiredGroup) {
                try {
                    await bot.sendMessage(apiKeys.requiredGroup, message, { parse_mode: 'HTML' });
                    sentCount++;
                } catch (e) { /* ignore group err */ }
            }
            if (bot && (target === 'bot' || target === 'all')) {
                const targets = usersList.slice(0, 200);
                for (const u of targets) {
                    if (!u.id) continue;
                    try {
                        await bot.sendMessage(u.id, message);
                        sentCount++;
                    } catch (e) { /* skip blocked */ }
                }
            }
            if (!Array.isArray(db.data.broadcasts)) db.data.broadcasts = [];
            db.data.broadcasts.push({
                id: 'bc_jarvis_' + Date.now(),
                target,
                message,
                sentCount,
                createdAt: Date.now(),
                via: agent.name
            });
            db.save(true);
            return { ok: true, target, sentCount, messagePreview: message.slice(0, 80) };
        }

        case 'control_groups': {
            if (perms.groups === false) return { ok: false, error: 'Agent lacks Groups permission.' };
            if (!db.data.adminSettings) db.data.adminSettings = {};
            if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
            const gm = db.data.adminSettings.groupManagement;
            const act = String(args.action || 'list').toLowerCase();

            if (act === 'list') {
                const groups = Object.entries(db.data?.groups || {}).map(([id, g]) => ({
                    id,
                    title: g.title || g.name || id,
                    type: g.type || 'group',
                    memberCount: g.memberCount || 0
                }));
                return { ok: true, groups, currentSettings: gm };
            }

            if (act === 'lock' || act === 'unlock') {
                const unlock = act === 'unlock';
                gm.globalChatUnlocked = unlock;
                db.save(true);
                let updated = 0;
                if (global.botInstance) {
                    const permsObj = unlock
                        ? { can_send_messages: true, can_send_photos: true, can_send_videos: true, can_send_other_messages: true }
                        : { can_send_messages: false, can_send_photos: false, can_send_videos: false, can_send_other_messages: false };
                    for (const chatId of Object.keys(db.data?.groups || {})) {
                        try {
                            await global.botInstance.setChatPermissions(chatId, permsObj);
                            updated++;
                        } catch (e) { /* skip */ }
                    }
                }
                return { ok: true, globalChatUnlocked: unlock, groupsUpdated: updated };
            }

            if (act === 'set_toggle') {
                const key = String(args.toggleKey || '');
                const allowed = new Set(['antiLink', 'antiSpam', 'autoApproveJoinRequests', 'autoRespond', 'welcomeMessage', 'autoDeleteSystemMessages']);
                if (!allowed.has(key)) return { ok: false, error: 'Invalid toggleKey.' };
                gm[key] = Boolean(args.toggleValue);
                if (key === 'autoApproveJoinRequests') {
                    db.data.adminSettings.autoApproveJoinRequests = Boolean(args.toggleValue);
                }
                db.save(true);
                return { ok: true, key, value: gm[key] };
            }
            return { ok: false, error: 'Unknown group action.' };
        }

        case 'control_livestream': {
            if (perms.groups === false) return { ok: false, error: 'Agent lacks Groups/Livestream permission.' };
            const settings = (db.getGroupSettings && db.getGroupSettings()) || db.data?.adminSettings?.groupManagement || {};
            const target = args.chatId
                ? livestreamBridge.parseChatId(args.chatId)
                : livestreamBridge.parseChatId(db.data?.adminSettings?.liveStreamTargetChat || db.data?.apiKeys?.requiredChannel || db.data?.apiKeys?.requiredGroup);
            if (target === null) return { ok: false, error: 'No target livestream channel or group configured.' };
            const act = String(args.action || 'status').toLowerCase();
            const endpointMap = { join: '/join', play: '/play', pause: '/pause', resume: '/resume', stop: '/stop', status: '/status' };
            const ep = endpointMap[act];
            if (!ep) return { ok: false, error: 'Unsupported livestream action.' };
            const result = await livestreamBridge.call(ep, { chatId: target, url: args.url, title: args.title, requestedBy: agent.name }, settings);
            return { ok: result?.ok !== false, ...result };
        }

        case 'update_settings': {
            if (perms.settings === false) return { ok: false, error: 'Agent lacks Settings permission.' };
            if (!db.data.adminSettings) db.data.adminSettings = {};
            if (!db.data.settings) db.data.settings = {};
            const changed = {};
            if (args.botName) {
                db.data.adminSettings.botName = String(args.botName).trim();
                changed.botName = db.data.adminSettings.botName;
            }
            if (typeof args.maintenanceMode === 'boolean') {
                db.data.settings.maintenanceMode = args.maintenanceMode;
                changed.maintenanceMode = args.maintenanceMode;
            }
            if (args.featureKey && typeof args.featureEnabled === 'boolean') {
                if (!db.data.settings.features) db.data.settings.features = {};
                db.data.settings.features[String(args.featureKey)] = args.featureEnabled;
                changed[args.featureKey] = args.featureEnabled;
            }
            db.save(true);
            return { ok: true, changed };
        }

        default:
            return { ok: false, error: `Unknown tool: ${name}` };
    }
}

async function generateContentWithFallback(ai, primaryModel, contents, config) {
    const fallbackModel = primaryModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
    const candidates = [primaryModel, fallbackModel];
    let lastErr;
    for (let i = 0; i < candidates.length; i++) {
        const m = candidates[i];
        try {
            const response = await ai.models.generateContent({ model: m, contents, config });
            return { response, usedModel: m };
        } catch (err) {
            lastErr = err;
            const msg = String(err?.message || '');
            const status = Number(err?.status || err?.statusCode || 0);
            const isTransient = status === 503 || status === 429 || /503|UNAVAILABLE|overloaded|high demand|429|RESOURCE_EXHAUSTED/i.test(msg);
            if (!isTransient || i === candidates.length - 1) throw err;
            await new Promise(r => setTimeout(r, 350));
        }
    }
    throw lastErr;
}

async function chatWithJarvis({ agentId, message, images = [], history = [] }) {
    const ai = createGeminiClient();
    const agent = getAgentById(agentId);
    const primaryModel = ALLOWED_TEXT_MODELS.has(agent.model) ? agent.model : 'gemini-4-hydrogen';
    const functionDeclarations = buildToolDeclarations(agent);

    const contents = [];
    for (const h of (Array.isArray(history) ? history.slice(-12) : [])) {
        if (!h || !h.text) continue;
        contents.push({
            role: h.role === 'model' ? 'model' : 'user',
            parts: [{ text: String(h.text) }]
        });
    }

    const userParts = [];
    for (const img of (Array.isArray(images) ? images.slice(0, 4) : [])) {
        if (img && img.data && img.mimeType) {
            userParts.push({
                inlineData: {
                    mimeType: String(img.mimeType),
                    data: String(img.data)
                }
            });
        }
    }
    if (message && String(message).trim()) {
        userParts.push({ text: String(message).trim() });
    } else if (userParts.length > 0) {
        userParts.push({ text: 'Please analyze this image and tell me what action should be taken.' });
    }
    if (userParts.length === 0) {
        const err = new Error('Message or image is required.');
        err.statusCode = 400;
        throw err;
    }

    contents.push({ role: 'user', parts: userParts });

    const langHint = agent.language === 'bn'
        ? 'Respond primarily in natural Bengali.'
        : agent.language === 'en'
            ? 'Respond primarily in clear English.'
            : 'Match the user language (Bengali or English).';

    const config = {
        systemInstruction: `${agent.systemPrompt}\n${langHint}\nAgent Name: ${agent.name} (${agent.role}). Keep responses crisp, structured, and helpful.`,
        tools: [{ functionDeclarations }]
    };

    const executedActions = [];
    const context = { navigateTo: null };

    let { response, usedModel } = await generateContentWithFallback(ai, primaryModel, contents, config);
    let round = 0;

    while (response.functionCalls && response.functionCalls.length > 0 && round < 5) {
        round++;
        const previousContent = response.candidates?.[0]?.content;
        if (!previousContent) break;
        contents.push(previousContent);

        const fnParts = [];
        for (const call of response.functionCalls) {
            let result;
            try {
                result = await executeJarvisTool(call.name, call.args || {}, agent, context);
            } catch (e) {
                result = { ok: false, error: e.message };
            }
            executedActions.push({
                tool: call.name,
                args: call.args || {},
                ok: result?.ok !== false
            });
            fnParts.push({
                functionResponse: {
                    id: call.id,
                    name: call.name,
                    response: { response: result }
                }
            });
        }
        contents.push({ role: 'user', parts: fnParts });
        ({ response, usedModel } = await generateContentWithFallback(ai, usedModel, contents, config));
    }

    return {
        success: true,
        agentId: agent.id,
        agentName: agent.name,
        model: usedModel,
        reply: (response.text || '').trim() || 'Done.',
        actions: executedActions,
        navigateTo: context.navigateTo
    };
}

async function runAiSystemAudit(agentId) {
    const ai = createGeminiClient();
    const agent = getAgentById(agentId);
    const usersList = Array.isArray(db.data?.users)
        ? db.data.users
        : Object.values(db.data?.users || {});
    const now = Date.now();
    const snapshot = {
        totalUsers: usersList.length,
        active24h: usersList.filter(u => (now - (u.lastActive || 0)) < 86400000).length,
        pendingDeposits: (db.data?.deposits || []).filter(d => d.status === 'pending').length,
        pendingVerifications: (db.data?.verifications || []).filter(v => v.status === 'pending').length,
        groups: Object.keys(db.data?.groups || {}).length,
        highTokenUsers: usersList
            .filter(u => (Number(u.tokens) || 0) > 5000)
            .slice(0, 10)
            .map(u => ({ id: u.id, username: u.username, tokens: u.tokens })),
        memory: {
            freeMb: Math.round(os.freemem() / 1024 / 1024),
            totalMb: Math.round(os.totalmem() / 1024 / 1024)
        }
    };

    const { response } = await generateContentWithFallback(
        ai,
        'gemini-4-hydrogen',
        `Audit this live system snapshot and return concise bullet points highlighting health, anomalies, pending work, and recommended admin actions:\n${JSON.stringify(snapshot, null, 2)}`,
        {
            systemInstruction: `You are ${agent.name}, system auditor for Auto Verify. Be concise and actionable.`
        }
    );
    return {
        success: true,
        report: (response.text || '').trim(),
        snapshot
    };
}

function attachJarvisLiveWebSocket(httpServer, verifyAdminTokenFn) {
    const wss = new WebSocketServer({ noServer: true });
    if (httpServer && !httpServer._hasCustomUpgradeRouter) {
        httpServer.on('upgrade', (request, socket, head) => {
            try {
                const urlObj = new URL(request.url, 'http://localhost');
                if (urlObj.pathname === '/ws/jarvis-live') {
                    wss.handleUpgrade(request, socket, head, (ws) => {
                        wss.emit('connection', ws, request);
                    });
                }
            } catch (e) { /* ignore */ }
        });
    }

    wss.on('connection', async (clientWs, req) => {
        const urlObj = new URL(req.url, 'http://localhost');
        const token = urlObj.searchParams.get('token') || '';
        const agentId = urlObj.searchParams.get('agentId') || '';

        if (!verifyAdminTokenFn || !verifyAdminTokenFn(token)) {
            clientWs.send(JSON.stringify({ error: 'Unauthorized admin session.' }));
            clientWs.close(4401, 'Unauthorized');
            return;
        }

        let ai;
        try {
            ai = createGeminiClient();
        } catch (e) {
            clientWs.send(JSON.stringify({ error: e.message }));
            clientWs.close(4400, e.message);
            return;
        }

        const agent = getAgentById(agentId);
        const voiceName = ALLOWED_VOICES.has(agent.voice) ? agent.voice : 'Zephyr';
        const functionDeclarations = buildToolDeclarations(agent);
        let session = null;

        try {
            session = await ai.live.connect({
                model: 'gemini-3.8-live',
                config: {
                    responseModalities: [Modality.AUDIO],
                    speechConfig: {
                        voiceConfig: { prebuiltVoiceConfig: { voiceName } }
                    },
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    tools: [{ functionDeclarations }],
                    systemInstruction: `${agent.systemPrompt}\nYou are in live real-time voice conversation with the Admin. Keep spoken answers crisp, natural, and responsive. You can understand Bengali and English and execute software control tools directly.`
                },
                callbacks: {
                    onopen: () => {
                        if (clientWs.readyState === 1) {
                            clientWs.send(JSON.stringify({ ready: true, agentName: agent.name, voice: voiceName }));
                        }
                    },
                    onmessage: async (message) => {
                        if (clientWs.readyState !== 1) return;
                        const content = message.serverContent;
                        if (content?.inputTranscription?.text) {
                            clientWs.send(JSON.stringify({ inputTranscript: content.inputTranscription.text }));
                        }
                        if (content?.outputTranscription?.text) {
                            clientWs.send(JSON.stringify({ outputTranscript: content.outputTranscription.text }));
                        }
                        for (const part of content?.modelTurn?.parts ?? []) {
                            if (part.inlineData?.data) {
                                clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
                            }
                        }
                        if (content?.interrupted) {
                            clientWs.send(JSON.stringify({ interrupted: true }));
                        }

                        if (message.toolCall?.functionCalls?.length) {
                            const responses = [];
                            const context = { navigateTo: null };
                            for (const call of message.toolCall.functionCalls) {
                                let result;
                                try {
                                    result = await executeJarvisTool(call.name, call.args || {}, agent, context);
                                } catch (err) {
                                    result = { ok: false, error: err.message };
                                }
                                clientWs.send(JSON.stringify({
                                    actionExecuted: {
                                        tool: call.name,
                                        ok: result?.ok !== false,
                                        navigateTo: context.navigateTo || null
                                    }
                                }));
                                responses.push({
                                    id: call.id,
                                    name: call.name,
                                    response: { response: result }
                                });
                            }
                            if (session) {
                                session.sendToolResponse({ functionResponses: responses });
                            }
                        }
                    },
                    onerror: (err) => {
                        console.error('[JARVIS LIVE ERROR]', err?.message || err);
                        if (clientWs.readyState === 1) {
                            clientWs.send(JSON.stringify({ error: err?.message || 'Live AI connection error' }));
                        }
                    },
                    onclose: () => {
                        if (clientWs.readyState === 1) {
                            clientWs.close();
                        }
                    }
                }
            });
        } catch (err) {
            console.error('[JARVIS LIVE CONNECT ERROR]', err);
            if (clientWs.readyState === 1) {
                clientWs.send(JSON.stringify({ error: err.message || 'Failed to connect Gemini Live' }));
                clientWs.close();
            }
            return;
        }

        clientWs.on('message', (raw) => {
            if (!session) return;
            try {
                const payload = JSON.parse(raw.toString());
                if (payload.audio) {
                    session.sendRealtimeInput({
                        audio: { data: payload.audio, mimeType: 'audio/pcm;rate=16000' }
                    });
                } else if (payload.video && payload.mimeType) {
                    session.sendRealtimeInput({
                        video: { data: payload.video, mimeType: payload.mimeType }
                    });
                } else if (payload.text) {
                    session.sendRealtimeInput({ text: String(payload.text) });
                }
            } catch (e) { /* ignore malformed frame */ }
        });

        clientWs.on('close', () => {
            try { if (session) session.close(); } catch (e) { /* ignore */ }
            session = null;
        });
    });

    return wss;
}

module.exports = {
    listAgents,
    getAgentById,
    saveAgent,
    setActiveAgent,
    deleteAgent,
    chatWithJarvis,
    runAiSystemAudit,
    attachJarvisLiveWebSocket,
    getGeminiApiKey
};
