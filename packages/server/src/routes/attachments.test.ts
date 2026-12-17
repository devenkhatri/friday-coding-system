import { test } from 'vitest';
import assert from 'node:assert/strict';
import { attachmentsRouter } from './attachments.js';
import * as attachments from '../services/attachments.js';
import { makeOwner, makeProject, makeTask, cleanupProject, withApp } from '../test/fixtures.js';

// Serving an attachment. A recorded flow's video is played and scrubbed in the
// browser by the Storyboard, and a browser will only let a user seek in a video
// whose server honours byte ranges: with no `Accept-Ranges` and no 206, Chrome
// reports an empty `video.seekable`, freezes the scrub bar, and silently drops
// every `currentTime =` - which is what makes a step thumbnail's click do
// nothing.

test('a video attachment is served with byte ranges, so the browser can seek in it', async () => {
  const owner = makeOwner().id;
  const projectId = makeProject({ owner }).id;
  try {
    const taskId = makeTask(projectId, { title: 'Verify run' }).id;
    // Stand-in for a recorded flow: the bytes do not have to decode, only to be
    // served the way a media element needs them.
    const body = Buffer.from('webm-bytes-'.repeat(100));
    const saved = attachments.save({
      data: body,
      filename: 'flow.webm',
      mediaType: 'video/webm',
      ownerKind: 'task',
      ownerId: taskId,
      kind: 'evidence',
      userId: owner,
    });

    await withApp(owner, [attachmentsRouter], async base => {
      const whole = await fetch(`${base}/api/attachments/${saved.id}`);
      assert.equal(whole.status, 200);
      assert.equal(
        whole.headers.get('accept-ranges'),
        'bytes',
        'the browser only offers a scrub bar when the server advertises byte ranges',
      );
      assert.equal(whole.headers.get('content-length'), String(body.length));

      const part = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: 'bytes=10-19' } });
      assert.equal(part.status, 206, 'a Range request must come back as partial content, not the whole file');
      assert.equal(part.headers.get('content-range'), `bytes 10-19/${body.length}`);
      assert.equal(part.headers.get('content-length'), '10');
      assert.equal(Buffer.from(await part.arrayBuffer()).toString(), body.subarray(10, 20).toString());

      // An open-ended range is what a media element sends when it seeks to a
      // point and wants everything from there on.
      const tail = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: 'bytes=1000-' } });
      assert.equal(tail.status, 206);
      assert.equal(tail.headers.get('content-range'), `bytes 1000-${body.length - 1}/${body.length}`);

      // A range that starts past the end is a 416, not a silent full body.
      const past = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: `bytes=${body.length}-` } });
      assert.equal(past.status, 416);
      assert.equal(past.headers.get('content-range'), `bytes */${body.length}`);

      // A suffix range is the LAST n bytes - a player reads a trailing index
      // this way, so serving the first n instead is silently wrong data.
      const suffix = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: 'bytes=-50' } });
      assert.equal(suffix.status, 206);
      assert.equal(suffix.headers.get('content-range'), `bytes ${body.length - 50}-${body.length - 1}/${body.length}`);
      assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), body.subarray(body.length - 50).toString());

      // Zero trailing bytes is well formed but cannot be served.
      const none = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: 'bytes=-0' } });
      assert.equal(none.status, 416);

      // A last-byte-pos past the end means "the rest of the file", not an error:
      // a client asking for a fixed-size window hits this on every short file.
      const window = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: 'bytes=1000-99999' } });
      assert.equal(window.status, 206, 'a range ending past EOF is satisfiable and clamps to the end');
      assert.equal(window.headers.get('content-range'), `bytes 1000-${body.length - 1}/${body.length}`);

      // A Range the server cannot parse or does not support must be ignored,
      // not rejected - the client still gets the file.
      for (const header of ['bytes=abc', 'bytes=0-9,20-29', 'bytes=-', 'items=0-9', 'bytes=900-100']) {
        const ignored = await fetch(`${base}/api/attachments/${saved.id}`, { headers: { Range: header } });
        assert.equal(ignored.status, 200, `Range: ${header} should be ignored, not refused`);
        assert.equal(ignored.headers.get('content-length'), String(body.length));
        assert.equal(Buffer.from(await ignored.arrayBuffer()).length, body.length);
      }

      // One ETag per attachment, not per response: an ETag names the
      // representation, so a client revalidating a seek must not be told the
      // file changed under it.
      const etag = whole.headers.get('etag');
      assert.ok(etag, 'the whole body carries a validator');
      assert.equal(part.headers.get('etag'), etag);
      assert.equal(suffix.headers.get('etag'), etag);
      assert.equal(window.headers.get('etag'), etag);
    });
  } finally {
    cleanupProject(projectId);
  }
});
