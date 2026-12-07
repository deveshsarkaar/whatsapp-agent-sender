const { normalizePhone, phoneToChatId } = require('./phone');

function parseInviteCode(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const urlMatch = text.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(text)) return text;
  return null;
}

function generateNumberSeries(from, to, limit = 1000) {
  const start = normalizePhone(from);
  const end = normalizePhone(to);
  if (!start || !end) throw new Error('Series ke start aur end number sahi dalo');
  const startDigits = start.replace('+', '');
  const endDigits = end.replace('+', '');
  if (startDigits.length !== endDigits.length) throw new Error('Series start/end ki length same honi chahiye');
  const a = BigInt(startDigits);
  const b = BigInt(endDigits);
  if (b < a) throw new Error('Series end number start se chhota hai');
  const total = Number(b - a + 1n);
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 1000, 5000));
  const numbers = [];
  for (let i = 0n; i < BigInt(Math.min(total, cappedLimit)); i += 1n) {
    numbers.push(`+${(a + i).toString().padStart(startDigits.length, '0')}`);
  }
  return { total, numbers, truncated: total > numbers.length };
}

function participantId(participant) {
  return participant?.id?._serialized || participant?.id || null;
}

function summarizeGroup(chat, myWid) {
  const participants = Array.isArray(chat?.participants) ? chat.participants : [];
  const me = participants.find((p) => participantId(p) === myWid);
  return {
    id: chat?.id?._serialized || chat?.id || null,
    name: chat?.name || null,
    participants: participants.length || chat?.participants?.length || null,
    isGroup: Boolean(chat?.isGroup),
    isJoined: Boolean(chat),
    isAdmin: Boolean(me?.isAdmin || me?.isSuperAdmin),
    isOwner: Boolean(me?.isSuperAdmin),
    inviteCode: chat?.inviteCode || null
  };
}

function serializedId(value) {
  return value?._serialized || value || null;
}

function summarizeTarget(chat, myWid) {
  const id = chat?.id?._serialized || chat?.id || null;
  const metadata = chat?.groupMetadata || {};
  const participants = Array.isArray(chat?.participants) ? chat.participants : (Array.isArray(metadata.participants) ? metadata.participants : []);
  const me = participants.find((p) => participantId(p) === myWid);
  const isGroup = Boolean(chat?.isGroup || chat?.id?.server === 'g.us' || String(id || '').endsWith('@g.us'));
  const isChannel = Boolean(chat?.isChannel || chat?.channelMetadata || String(id || '').endsWith('@newsletter') || chat?.id?.server === 'newsletter');
  const parentGroupId = serializedId(chat?.parentGroupId) || serializedId(metadata.parentGroupId) || serializedId(metadata.linkedParentGroupId) || serializedId(metadata.parentGroup) || null;
  const isCommunityAnnouncement = Boolean(chat?.isCommunityAnnouncement || metadata.isCommunityAnnouncement || metadata.isCommunityAnnouncementGroup || chat?.isParentGroup || metadata.isParentGroup);
  const isCommunitySubgroup = Boolean(parentGroupId || chat?.isSubGroup || metadata.isSubGroup);
  const type = isChannel ? 'channel' : isCommunityAnnouncement ? 'community_announcement' : isCommunitySubgroup ? 'community_group' : isGroup ? 'group' : 'chat';
  const isAdmin = Boolean(me?.isAdmin || me?.isSuperAdmin || chat?.isAdmin || chat?.role === 'admin' || chat?.role === 'owner' || chat?.channelMetadata?.membershipType === 'admin' || chat?.channelMetadata?.membershipType === 'owner');
  const isOwner = Boolean(me?.isSuperAdmin || chat?.isOwner || chat?.role === 'owner' || chat?.channelMetadata?.membershipType === 'owner');
  const adminUnknown = Boolean(isGroup && !participants.length && !isAdmin && !isOwner);
  const canSend = isChannel ? !chat?.isReadOnly : Boolean(isGroup && !chat?.isReadOnly);
  return {
    id,
    name: chat?.name || chat?.formattedTitle || metadata.subject || chat?.channelMetadata?.title || id,
    type,
    parentGroupId,
    communityId: parentGroupId || (isCommunityAnnouncement ? id : null),
    isCommunityAnnouncement,
    isCommunityGroup: isCommunitySubgroup,
    participants: participants.length || chat?.subscriberCount || chat?.channelMetadata?.subscribersCount || null,
    isAdmin,
    isOwner,
    adminUnknown,
    own: Boolean(isAdmin || isOwner),
    canSend,
    isReadOnly: Boolean(chat?.isReadOnly)
  };
}

async function listTargets(manager, profileId, { ownOnly = false } = {}) {
  const client = await manager.ensureReady(profileId);
  const myWid = client.info?.wid?._serialized || manager.getProfileState(profileId).info?.wid || null;
  const chats = await manager.getChatsWithRetry(profileId);
  const channels = typeof client.getChannels === 'function' ? await client.getChannels().catch(() => []) : [];
  const byId = new Map();
  for (const chat of [...chats, ...channels]) {
    const id = chat?.id?._serialized || chat?.id;
    if (id && !byId.has(id)) byId.set(id, chat);
  }
  return [...byId.values()]
    .map((chat) => summarizeTarget(chat, myWid))
    .filter((target) => target.id && ['group', 'community_announcement', 'community_group', 'channel'].includes(target.type))
    .filter((target) => !ownOnly || target.own || target.adminUnknown)
    .sort((a, b) => `${a.type}-${a.name || ''}`.localeCompare(`${b.type}-${b.name || ''}`));
}

async function inspectGroupLink(manager, profileId, link) {
  const inviteCode = parseInviteCode(link);
  if (!inviteCode) throw new Error('Valid WhatsApp group link dalo');
  const client = await manager.ensureReady(profileId);
  const myWid = client.info?.wid?._serialized || manager.getProfileState(profileId).info?.wid || null;
  let inviteInfo = null;
  if (typeof client.getInviteInfo === 'function') {
    inviteInfo = await client.getInviteInfo(inviteCode).catch((error) => ({ error: error.message }));
  }
  const chats = await manager.getChatsWithRetry(profileId);
  const joined = chats.find((chat) => chat.isGroup && (chat.inviteCode === inviteCode || chat.id?._serialized === inviteInfo?.id?._serialized || chat.name === inviteInfo?.subject || chat.name === inviteInfo?.name));
  const summary = joined ? summarizeGroup(joined, myWid) : {
    id: inviteInfo?.id?._serialized || null,
    name: inviteInfo?.subject || inviteInfo?.name || null,
    participants: inviteInfo?.size || inviteInfo?.participants?.length || null,
    isGroup: true,
    isJoined: false,
    isAdmin: false,
    isOwner: false,
    inviteCode
  };
  return {
    inviteCode,
    ...summary,
    ownGroup: Boolean(summary.isJoined && (summary.isAdmin || summary.isOwner)),
    note: summary.isJoined
      ? (summary.isAdmin || summary.isOwner ? 'Ye group connected WhatsApp par hai aur aap admin/owner side par ho.' : 'Ye group connected WhatsApp par joined hai, lekin admin/owner confirm nahi hua.')
      : 'Group link mila, lekin connected WhatsApp par joined/admin confirm nahi hua.'
  };
}

// Group-add delays: har number ke beech ka delay 5 second se kam nahi ho sakta
// (server par bhi enforce hota hai) — isse kam delay ban risk badhata hai.
const MIN_ADD_DELAY_MS = 5000;
const DEFAULT_ADD_DELAY_MS = 8000;
const DEFAULT_BATCH_DELAY_MS = 60000;
const MAX_BATCH_DELAY_MS = 600000;
const MAX_ADD_BATCH_SIZE = 10;

function normalizeAddDelays(input = {}) {
  const rawDelay = input.delayMs == null || input.delayMs === '' ? DEFAULT_ADD_DELAY_MS : Number(input.delayMs);
  const delayMs = Math.max(MIN_ADD_DELAY_MS, Number.isFinite(rawDelay) ? rawDelay : DEFAULT_ADD_DELAY_MS);
  const rawBatch = input.batchDelayMs == null || input.batchDelayMs === '' ? DEFAULT_BATCH_DELAY_MS : Number(input.batchDelayMs);
  const batchDelayMs = Math.min(MAX_BATCH_DELAY_MS, Math.max(0, Number.isFinite(rawBatch) ? rawBatch : DEFAULT_BATCH_DELAY_MS));
  return { delayMs, batchDelayMs };
}

// Kam delay par ban-risk warning (UI me bhi yahi thresholds dikhte hain).
function addDelayWarning(input = {}) {
  const { delayMs, batchDelayMs } = normalizeAddDelays(input);
  if (delayMs < 8000) return 'Har number ke beech delay 8 second se kam hai — number ban hone ka risk badhega.';
  if (batchDelayMs < 30000) return 'Batch ke baad ka pause 30 second se kam hai — number ban hone ka risk badhega.';
  return null;
}

function isFatalAddError(message) {
  return /disconnect|auth|not ready|closed|rate|spam|block/i.test(String(message || ''));
}

function inviteMessageForGroup(groupName, inviteLink) {
  const name = groupName || 'is group';
  return `Namaste! Aapko '${name}' group me add karne ki koshish ki thi, par aapki privacy setting ki wajah se add nahi ho paya. Join karne ke liye is link par click karein: ${inviteLink}`;
}

async function resolveGroupInviteLink(chat) {
  if (typeof chat.getInviteCode === 'function') {
    const code = await chat.getInviteCode();
    if (code) return `https://chat.whatsapp.com/${code}`;
  }
  if (chat.inviteCode) return `https://chat.whatsapp.com/${chat.inviteCode}`;
  return null;
}

// addParticipants ke result se ek number ka outcome nikalo.
// whatsapp-web.js kabhi throw karta hai, kabhi per-participant status array deta hai.
function classifyAddResult(result) {
  if (Array.isArray(result) && result.length) {
    const bad = result.find((entry) => {
      const status = Number(entry?.status ?? entry?.code ?? 200);
      return Number.isFinite(status) && status !== 200 && status !== 201;
    });
    if (bad) return { ok: false, reason: `Add nahi hua (status ${bad.status ?? bad.code})` };
    return { ok: true };
  }
  return { ok: true };
}

async function addParticipantsBatch(manager, profileId, groupId, numbers, options = {}) {
  const { delayMs, batchDelayMs } = normalizeAddDelays(options);
  const inviteOnFail = options.inviteOnFail !== false;
  const sleepFn = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Number(ms)));
  const client = await manager.ensureReady(profileId);
  const chat = await client.getChatById(groupId);
  if (!chat || !chat.isGroup) throw new Error('Group not found');
  const myWid = client.info?.wid?._serialized || null;
  const summary = summarizeGroup(chat, myWid);
  if (!summary.isAdmin && !summary.isOwner) throw new Error('Is group me add karne ke liye connected WhatsApp admin/owner hona chahiye');
  if (typeof chat.addParticipants !== 'function') throw new Error('addParticipants is whatsapp-web.js version me available nahi hai');
  const existing = new Set((chat.participants || []).map((p) => participantId(p)));
  const results = [];
  let inviteLink = null;
  let inviteLinkTried = false;
  let attempted = false;
  let fatalBreak = false;

  async function tryInvite(number, chatId, reason) {
    if (!inviteOnFail) return { number, status: 'failed', reason };
    try {
      if (!inviteLinkTried) {
        inviteLinkTried = true;
        inviteLink = await resolveGroupInviteLink(chat);
      }
      if (!inviteLink) return { number, status: 'failed', reason: `${reason}; group invite link nahi mila` };
      await client.sendMessage(chatId, inviteMessageForGroup(summary.name, inviteLink));
      return { number, status: 'invited', reason, inviteLink };
    } catch (inviteError) {
      return { number, status: 'failed', reason: `${reason}; invite bhi nahi bheja: ${inviteError.message}` };
    }
  }

  for (const number of numbers) {
    const chatId = phoneToChatId(number);
    if (!chatId) {
      results.push({ number, status: 'skipped', reason: 'Invalid number' });
      continue;
    }
    if (existing.has(chatId)) {
      results.push({ number, status: 'skipped', reason: 'Already in group' });
      continue;
    }
    attempted = true;
    try {
      const result = await chat.addParticipants([chatId]);
      const classified = classifyAddResult(result);
      if (classified.ok) {
        results.push({ number, status: 'added', result: result ? String(JSON.stringify(result)).slice(0, 500) : null });
      } else {
        results.push(await tryInvite(number, chatId, classified.reason));
      }
    } catch (error) {
      if (isFatalAddError(error.message)) {
        results.push({ number, status: 'failed', reason: error.message });
        fatalBreak = true;
        break;
      }
      results.push(await tryInvite(number, chatId, error.message));
    }
    if (delayMs > 0) await sleepFn(delayMs);
  }
  // Batch ke baad ka extra pause — agle batch se pehle ka gap.
  if (attempted && !fatalBreak && batchDelayMs > 0) await sleepFn(batchDelayMs);
  return { group: summary, results };
}

module.exports = { parseInviteCode, generateNumberSeries, inspectGroupLink, addParticipantsBatch, summarizeGroup, summarizeTarget, listTargets, normalizeAddDelays, addDelayWarning, inviteMessageForGroup, resolveGroupInviteLink, isFatalAddError, MIN_ADD_DELAY_MS, DEFAULT_ADD_DELAY_MS, DEFAULT_BATCH_DELAY_MS, MAX_ADD_BATCH_SIZE };
