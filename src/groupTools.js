const { normalizePhone, phoneToChatId } = require('./phone');
const { getAntiBan, randomDelayMs, randomBatchBreakMs } = require('./antiBan');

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
  if (!start || !end) throw new Error('Enter valid series start and end numbers');
  const startDigits = start.replace('+', '');
  const endDigits = end.replace('+', '');
  if (startDigits.length !== endDigits.length) throw new Error('Series start and end must have the same length');
  const a = BigInt(startDigits);
  const b = BigInt(endDigits);
  if (b < a) throw new Error('Series end number is smaller than the start number');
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
  if (!inviteCode) throw new Error('Enter a valid WhatsApp group link');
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
      ? (summary.isAdmin || summary.isOwner ? 'This group is on the connected WhatsApp and you are on the admin/owner side.' : 'This group is joined on the connected WhatsApp, but admin/owner status is not confirmed.')
      : 'Group link found, but it is not joined on the connected WhatsApp and admin status is not confirmed.'
  };
}

// Group-add delays: the delay between numbers cannot be less than 5 seconds
// (also enforced on the server) — a smaller delay increases the ban risk.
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

// Ban-risk warning for small delays (the UI shows the same thresholds).
function addDelayWarning(input = {}) {
  const { delayMs, batchDelayMs } = normalizeAddDelays(input);
  if (delayMs < 8000) return 'Delay between numbers is less than 8 seconds — the risk of the number being banned increases.';
  if (batchDelayMs < 30000) return 'Pause after each batch is less than 30 seconds — the risk of the number being banned increases.';
  return null;
}

function isFatalAddError(message) {
  return /disconnect|auth|not ready|closed|rate|spam|block/i.test(String(message || ''));
}

function inviteMessageForGroup(groupName, inviteLink) {
  const name = groupName || 'is group';
  return `Hello! We tried to add you to the '${name}' group, but your privacy settings did not allow it. Click this link to join: ${inviteLink}`;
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
// whatsapp-web.js sometimes throws, sometimes returns a per-participant status array.
function classifyAddResult(result) {
  if (Array.isArray(result) && result.length) {
    const bad = result.find((entry) => {
      const status = Number(entry?.status ?? entry?.code ?? 200);
      return Number.isFinite(status) && status !== 200 && status !== 201;
    });
    if (bad) return { ok: false, reason: `Could not add (status ${bad.status ?? bad.code})` };
    return { ok: true };
  }
  return { ok: true };
}

async function addParticipantsBatch(manager, profileId, groupId, numbers, options = {}) {
  const { delayMs, batchDelayMs } = normalizeAddDelays(options);
  // Anti-ban randomisation applies only when an antiBan object is passed
  // (server passes the saved settings); without it, the explicit
  // delayMs/batchDelayMs are used exactly as given.
  const antiBan = options.antiBan ? getAntiBan({ antiBan: options.antiBan }) : null;
  const perNumberDelayMs = () => (antiBan && antiBan.enabled ? randomDelayMs(antiBan) : delayMs);
  const batchPauseMs = () => (antiBan && antiBan.enabled ? randomBatchBreakMs(antiBan) : batchDelayMs);
  const inviteOnFail = options.inviteOnFail !== false;
  const sleepFn = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Number(ms)));
  const client = await manager.ensureReady(profileId);
  const chat = await client.getChatById(groupId);
  if (!chat || !chat.isGroup) throw new Error('Group not found');
  const myWid = client.info?.wid?._serialized || null;
  const summary = summarizeGroup(chat, myWid);
  if (!summary.isAdmin && !summary.isOwner) throw new Error('The connected WhatsApp must be an admin/owner of this group to add members');
  if (typeof chat.addParticipants !== 'function') throw new Error('addParticipants is not available in this whatsapp-web.js version');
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
      if (!inviteLink) return { number, status: 'failed', reason: `${reason}; group invite link not found` };
      await client.sendMessage(chatId, inviteMessageForGroup(summary.name, inviteLink));
      return { number, status: 'invited', reason, inviteLink };
    } catch (inviteError) {
      return { number, status: 'failed', reason: `${reason}; invite was not sent either: ${inviteError.message}` };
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
    const waitMs = perNumberDelayMs();
    if (waitMs > 0) await sleepFn(waitMs);
  }
  // Extra pause after a batch — the gap before the next batch.
  const pauseMs = batchPauseMs();
  if (attempted && !fatalBreak && pauseMs > 0) await sleepFn(pauseMs);
  return { group: summary, results };
}

// --- Communities ---
// A community is its announcement group plus its subgroups. WhatsApp
// exposes both as ordinary @g.us chats; the subgroup points back at the
// announcement group through parentGroupId/communityId. Grouping them
// here (pure function, tested) is what lets the UI show "your
// communities" instead of a flat list of groups.
function groupChatsByCommunity(targets) {
  const byId = new Map();
  const ensure = (id, name) => {
    if (!byId.has(id)) byId.set(id, { id, name: name || null, subgroups: [], memberCount: null });
    const community = byId.get(id);
    if (!community.name && name) community.name = name;
    return community;
  };
  for (const target of targets || []) {
    if (target.type === 'community_announcement') {
      ensure(target.id, target.name);
    } else if (target.type === 'community_group' && target.communityId) {
      ensure(target.communityId, null).subgroups.push(target);
    }
  }
  // A subgroup whose announcement group is not in the chat list still
  // forms a community (named after its parent id until seen).
  return [...byId.values()].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

async function listCommunities(manager, profileId) {
  const targets = await listTargets(manager, profileId, {});
  return groupChatsByCommunity(targets);
}

// One export row per community member — the same columns as the
// extension's export (Name, Number, ChatID, Source, ParticipantRole).
// The number is filled ONLY when WhatsApp exposes a real phone number
// for the member: a Chat ID's digits are never treated as a phone
// number, so @lid members export with an empty number.
function memberRowFromParticipant(participant, source, contact) {
  const id = participant?.id?._serialized || participant?.id || null;
  if (!id) return null;
  const chatId = String(id);
  const name = String(contact?.pushname || contact?.name || contact?.verifiedName || '').trim();
  let number = '';
  if (/^\d{7,15}@c\.us$/i.test(chatId)) {
    number = chatId.split('@')[0];
  } else if (contact?.number) {
    const digits = String(contact.number).replace(/\D/g, '');
    if (/^\d{7,15}$/.test(digits)) number = digits;
  }
  const role = participant?.isSuperAdmin ? 'Owner' : participant?.isAdmin ? 'Admin' : 'Member';
  return { name, number, chatId, source: String(source || ''), participantRole: role };
}

const MAX_COMMUNITY_EXPORT_ROWS = 5000;

// Fetch every member of the selected communities (announcement group +
// all subgroups), deduped by Chat ID. Names come from a best-effort
// contact lookup in small batches — a member whose contact cannot be
// read still exports with their Chat ID and role.
async function getCommunityMembers(manager, profileId, communityIds) {
  const client = await manager.ensureReady(profileId);
  const communities = await listCommunities(manager, profileId);
  const wanted = new Set((communityIds || []).map(String));
  const selected = communities.filter((c) => wanted.has(String(c.id)));
  if (!selected.length) throw new Error('Select at least one community');
  const byId = new Map();
  const rows = [];
  const seen = new Set();
  for (const community of selected) {
    const groupIds = [community.id, ...community.subgroups.map((s) => s.id)];
    const source = `Community: ${community.name || community.id}`;
    let communityMembers = 0;
    for (const groupId of groupIds) {
      let chat = null;
      try { chat = await client.getChatById(groupId); } catch { /* group unreadable — skip it */ }
      const participants = Array.isArray(chat?.participants) ? chat.participants : [];
      // Contact lookups in batches of 10 so a 1,000-member community
      // does not fire 1,000 lookups at once.
      for (let offset = 0; offset < participants.length; offset += 10) {
        const batch = participants.slice(offset, offset + 10);
        const contacts = await Promise.all(batch.map(async (participant) => {
          const pid = participant?.id?._serialized || participant?.id;
          if (!pid || typeof client.getContactById !== 'function') return null;
          try { return await client.getContactById(pid); } catch { return null; }
        }));
        for (let i = 0; i < batch.length; i += 1) {
          const row = memberRowFromParticipant(batch[i], source, contacts[i]);
          if (!row) continue;
          const key = row.chatId.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push(row);
          communityMembers += 1;
          if (rows.length >= MAX_COMMUNITY_EXPORT_ROWS) break;
        }
        if (rows.length >= MAX_COMMUNITY_EXPORT_ROWS) break;
      }
      if (rows.length >= MAX_COMMUNITY_EXPORT_ROWS) break;
    }
    byId.set(community.id, { id: community.id, name: community.name, members: communityMembers });
    if (rows.length >= MAX_COMMUNITY_EXPORT_ROWS) break;
  }
  return {
    rows,
    count: rows.length,
    truncated: rows.length >= MAX_COMMUNITY_EXPORT_ROWS,
    communities: [...byId.values()]
  };
}

module.exports = { parseInviteCode, generateNumberSeries, inspectGroupLink, addParticipantsBatch, summarizeGroup, summarizeTarget, listTargets, normalizeAddDelays, addDelayWarning, inviteMessageForGroup, resolveGroupInviteLink, isFatalAddError, groupChatsByCommunity, listCommunities, memberRowFromParticipant, getCommunityMembers, MAX_COMMUNITY_EXPORT_ROWS, MIN_ADD_DELAY_MS, DEFAULT_ADD_DELAY_MS, DEFAULT_BATCH_DELAY_MS, MAX_ADD_BATCH_SIZE };
