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

async function addParticipantsBatch(manager, profileId, groupId, numbers, { delayMs = 8000 } = {}) {
  const client = await manager.ensureReady(profileId);
  const chat = await client.getChatById(groupId);
  if (!chat || !chat.isGroup) throw new Error('Group not found');
  const myWid = client.info?.wid?._serialized || null;
  const summary = summarizeGroup(chat, myWid);
  if (!summary.isAdmin && !summary.isOwner) throw new Error('Is group me add karne ke liye connected WhatsApp admin/owner hona chahiye');
  if (typeof chat.addParticipants !== 'function') throw new Error('addParticipants is whatsapp-web.js version me available nahi hai');
  const existing = new Set((chat.participants || []).map((p) => participantId(p)));
  const results = [];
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
    try {
      const result = await chat.addParticipants([chatId]);
      results.push({ number, status: 'added_or_requested', result: result ? String(JSON.stringify(result)).slice(0, 500) : null });
    } catch (error) {
      results.push({ number, status: 'failed', reason: error.message });
      if (/disconnect|auth|not ready|closed|rate|spam|block/i.test(error.message)) break;
    }
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
  }
  return { group: summary, results };
}

module.exports = { parseInviteCode, generateNumberSeries, inspectGroupLink, addParticipantsBatch, summarizeGroup, summarizeTarget, listTargets };
