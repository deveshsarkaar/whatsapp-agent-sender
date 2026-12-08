// Image / document attachments for sends.
//
// An uploaded file is stored under data/media/ (never pushed to Git —
// user content, like the session files) and referenced by its mediaId.
// At send time it is loaded as a whatsapp-web.js MessageMedia and sent
// with the message text as its caption. Images and videos go as
// type 'image'; everything else goes as type 'document'.

const fs = require('fs');
const path = require('path');
const { DATA_DIR, readJson, writeJson } = require('./store');

const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MAX_MEDIA_BYTES = 16 * 1024 * 1024; // WhatsApp Web media limit

function mediaTypeFor(mimetype) {
  const type = String(mimetype || '').toLowerCase();
  if (type.startsWith('image/') || type.startsWith('video/')) return 'image';
  return 'document';
}

function saveMedia(buffer, filename, mimetype, licenseId = null) {
  if (!buffer || !buffer.length) throw new Error('File is empty');
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error('File is larger than 16 MB');
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const mediaId = `media-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const safeName = String(filename || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 100) || 'file';
  const storedName = `${mediaId}-${safeName}`;
  fs.writeFileSync(path.join(MEDIA_DIR, storedName), buffer);
  const index = readJson('media.json', []);
  const entry = {
    mediaId,
    filename: String(filename || 'file'),
    storedName,
    mimetype: String(mimetype || 'application/octet-stream'),
    type: mediaTypeFor(mimetype),
    size: buffer.length,
    licenseId: licenseId || null,
    createdAt: new Date().toISOString()
  };
  index.push(entry);
  writeJson('media.json', index.slice(-50));
  return entry;
}

function loadMedia(mediaId, licenseId = null) {
  const entry = readJson('media.json', []).find((m) => m.mediaId === mediaId && (m.licenseId || null) === (licenseId || null));
  if (!entry) return null;
  const file = path.join(MEDIA_DIR, entry.storedName);
  if (!fs.existsSync(file)) return null;
  return { ...entry, path: file };
}

// Build the whatsapp-web.js MessageMedia for a stored upload, or null
// when the media id is unknown / the file is gone.
function mediaToMessageMedia(mediaId, licenseId = null) {
  const media = loadMedia(mediaId, licenseId);
  if (!media) return null;
  const { MessageMedia } = require('whatsapp-web.js');
  return MessageMedia.fromFilePath(media.path);
}

module.exports = { saveMedia, loadMedia, mediaToMessageMedia, mediaTypeFor, MAX_MEDIA_BYTES };
