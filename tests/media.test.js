const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { saveMedia, loadMedia, mediaTypeFor, MAX_MEDIA_BYTES } = require('../src/media');
const { DATA_DIR } = require('../src/store');

test('mediaTypeFor: images and videos are image, the rest are documents', () => {
  assert.equal(mediaTypeFor('image/jpeg'), 'image');
  assert.equal(mediaTypeFor('video/mp4'), 'image');
  assert.equal(mediaTypeFor('application/pdf'), 'document');
  assert.equal(mediaTypeFor('application/vnd.ms-excel'), 'document');
});

test('saveMedia stores the file and loadMedia reads it back', () => {
  const buffer = Buffer.from('fake-image-bytes');
  const entry = saveMedia(buffer, 'photo.jpg', 'image/jpeg');
  assert.equal(entry.type, 'image');
  assert.equal(entry.size, buffer.length);
  const loaded = loadMedia(entry.mediaId);
  assert.ok(loaded);
  assert.equal(fs.readFileSync(loaded.path).toString(), 'fake-image-bytes');
  // Clean up the test file so the media store stays empty.
  fs.unlinkSync(loaded.path);
  const indexPath = path.join(DATA_DIR, 'media.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')).filter((m) => m.mediaId !== entry.mediaId);
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));
  assert.equal(loadMedia(entry.mediaId), null);
});

test('saveMedia rejects empty and oversized files', () => {
  assert.throws(() => saveMedia(Buffer.alloc(0), 'x.jpg', 'image/jpeg'), /empty/);
  assert.throws(() => saveMedia(Buffer.alloc(MAX_MEDIA_BYTES + 1), 'x.jpg', 'image/jpeg'), /16 MB/);
});
