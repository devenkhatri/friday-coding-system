import { Router } from 'express';
import type { AuthedRequest } from '../auth.js';
import { HttpError } from '../util.js';
import * as assistant from '../services/assistant.js';
import * as habits from '../services/habits.js';
import * as learning from '../services/learning.js';
import { optionalId, parseBody, parseQuery, z } from '../validate.js';
import type { AssistantTurn, AssistantTurnResult } from '@friday/shared';

export const assistantRouter = Router();

// A screenshot arrives as base64 in the turn's body. Anything unexpected is
// dropped rather than refused: a turn is worth more than the picture.
const SCREEN_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
// A 1568 px JPEG is a few hundred KB; the body parser stops at 2 MB anyway.
const MAX_SCREEN_CHARS = 1_400_000;

function parseScreen(raw: unknown): assistant.Screen | null {
  if (!raw || typeof raw !== 'object') return null;
  const shot = raw as { data?: string; media_type?: string };
  const data = String(shot.data ?? '');
  const mediaType = String(shot.media_type ?? 'image/jpeg');
  if (!data || data.length > MAX_SCREEN_CHARS || !SCREEN_TYPES.includes(mediaType)) return null;
  return { data, media_type: mediaType };
}

// ---------- request shapes ----------
//
// `context` is what the browser reports about itself - what page it is on, what
// it could press, whether a dialog is open - so every field here is lenient by
// design: an odd or absent value falls back to "nothing to report" rather than
// a 400, the same as the hand-written coercions this schema replaces. `text` is
// free speech and stays a loose string; assistant.say() itself is what rejects
// an empty one ("say something first").

// Whatever the browser sent, read as text: an object stringifies to
// "[object Object]" rather than being refused, which is the leniency above.
const asText = (v: unknown): string => String(v);

const truthyNumberOrNull = z
  .unknown()
  .optional()
  .transform(v => (v ? Number(v) : null));

const positiveNumberOrNull = z
  .unknown()
  .optional()
  .transform(v => {
    const n = Number(v);
    return n > 0 ? n : null;
  });

// The ticket open in the New Task dialog, if one is: a draft row's id, or null
// for a form the human started blank. Absent when no dialog is open at all.
const draftSchema = z
  .unknown()
  .nullish()
  .transform(v => {
    if (v == null || typeof v !== 'object') return null;
    const id = Number((v as { id?: unknown }).id);
    return { id: id > 0 ? id : null };
  });

// What the browser can see it could press/scroll. Bounded here too, so a page
// with hundreds of elements cannot blow up the snapshot.
const clickablesSchema = z
  .array(z.unknown())
  .catch([])
  .transform(arr =>
    arr
      .slice(0, 200)
      .map(c => String(c).replace(/\s+/g, ' ').trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 40),
  );

// The regions of the screen that scroll, in the order the browser saw them: the
// first is what a plain "scroll down" moves, so the order matters.
const scrollablesSchema = z
  .array(z.unknown())
  .catch([])
  .transform(arr =>
    arr
      .slice(0, 40)
      .map(s => String(s).replace(/\s+/g, ' ').trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 8),
  );

const sayContextSchema = z
  .unknown()
  .optional()
  .transform(v => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {}))
  .pipe(
    z.object({
      path: z
        .unknown()
        .optional()
        .transform(v => (v ? asText(v) : undefined)),
      project_id: truthyNumberOrNull,
      task_id: truthyNumberOrNull,
      can_see_screen: z
        .unknown()
        .optional()
        .transform(v => v === true),
      draft: draftSchema,
      whiteboard_id: positiveNumberOrNull,
      clickables: clickablesSchema,
      scrollables: scrollablesSchema,
    }),
  );

const sayBody = z.object({
  text: z
    .unknown()
    .optional()
    .transform(v => asText(v ?? '')),
  context: sayContextSchema,
  screen: z.unknown().optional(),
});

// `keep` absent is the old, plain prewarm; see the route below for what the
// two explicit values mean.
const prewarmBody = z.object({ keep: z.boolean().optional() });

// A query string only ever carries strings, so "was ?prewarm=1 sent at all"
// is exactly this, not a boolean coercion of whatever else might show up.
const statusQuery = z.object({
  prewarm: z
    .unknown()
    .optional()
    .transform(v => v === '1'),
});

const vocabularyQuery = z.object({ project_id: optionalId });

// One turn as the browser sent it: what was said, where they are in the app,
// and the screenshot when Friday asked for one. Read through the one schema
// above, in one place, so the plain route and the streaming one cannot drift
// apart.
function turnOf(req: { body?: unknown }): {
  text: string;
  ctx: z.infer<typeof sayContextSchema>;
  screen: assistant.Screen | null;
} {
  const body = parseBody(sayBody, req.body);
  return { text: body.text, ctx: body.context, screen: parseScreen(body.screen) };
}

// One turn of the conversation: what was said, plus where the person is in the
// app, and a screenshot of their screen when Friday asked for one. Waits for the
// brain, so the reply can be spoken as soon as it arrives. Kept exactly as it
// was: the second, screenshot pass of a turn and any older client still use it.
assistantRouter.post('/assistant/say', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const turn = turnOf(req);
  const payload: AssistantTurnResult = await assistant.say(user, turn.text, turn.ctx, turn.screen);
  res.json(payload);
});

// The same turn, answered as it is written (step 4.2). The brain writes the
// sentences to be spoken before the marker line that carries the actions, so
// those sentences go out as `delta` events and the person hears the first one
// while the rest is still being thought out; `result` carries the whole
// TurnResult, and is the only thing that makes anything happen on the screen.
//
// `reset` means the prose so far was not the answer after all - the reply it
// came from turned out to be a lookup - so the client drops it and waits.
assistantRouter.post('/assistant/say/stream', async (req, res) => {
  const user = (req as AuthedRequest).user;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    // Nothing between here and the browser may hold a delta back; the whole
    // point of this route is that the first sentence arrives early.
    'X-Accel-Buffering': 'no',
  });
  // The response, not the request: a POST's request stream closes as soon as
  // its body has been read, which is long before the answer is written.
  let open = true;
  res.on('close', () => {
    open = false;
  });
  const send = (event: string, payload: object) => {
    if (!open) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  try {
    // Parsed inside the try: the headers are already out, so a bad body has to
    // leave as an `error` event rather than as a 400 nobody can send any more.
    const turn = turnOf(req);
    const result: AssistantTurnResult = await assistant.say(user, turn.text, turn.ctx, turn.screen, {
      onDelta: text => send('delta', { text }),
      onReset: () => send('reset', {}),
    });
    send('result', result);
  } catch (err) {
    send('error', {
      status: err instanceof HttpError ? err.status : 500,
      message: err instanceof Error ? err.message : 'Friday could not answer that.',
    });
  } finally {
    if (open) res.end();
  }
});

assistantRouter.get('/assistant/session', (req, res) => {
  const user = (req as AuthedRequest).user;
  const payload: { session: unknown; turns: AssistantTurn[] } = assistant.history(user.id);
  res.json(payload);
});

// Called when the panel opens or the desktop app starts: spin up this user's
// warm CLI process so the first request answers fast. `keep: true` (step 6.1)
// is the desktop's wake-word effect saying the process should stay warm for
// as long as the wake word is armed, not just for the next 30 idle minutes;
// `keep: false` is the same effect turning the wake word back off.
assistantRouter.post('/assistant/prewarm', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { keep } = parseBody(prewarmBody, req.body);
  if (keep === false) assistant.releaseWarm(user.id);
  else assistant.prewarm(user.id, keep === true);
  res.json({ ok: true });
});

// Whether this user's warm CLI process is cold, warming or ready, for the
// panel to show while a spoken request would otherwise just seem to hang
// (step 6.1). `?prewarm=1` lets a poll kick a cold process on the caller's
// behalf instead of the person having to open the panel first to trigger one;
// `assistant.prewarm` is already a no-op once a process exists for the key,
// so polling with the flag set is always safe to repeat.
assistantRouter.get('/assistant/status', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { prewarm } = parseQuery(statusQuery, req.query);
  let status = assistant.brainStatus(user.id);
  if (prewarm && status.talk === 'cold') {
    assistant.prewarm(user.id);
    status = assistant.brainStatus(user.id);
  }
  const payload: assistant.BrainStatus = status;
  res.json(payload);
});

// Names the transcriber should get right for this person on this project.
assistantRouter.get('/assistant/vocabulary', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { project_id: projectId } = parseQuery(vocabularyQuery, req.query);
  res.json({ words: habits.vocabulary(user.id, projectId) });
});

// What Friday has learned about how this person speaks, and the corrections behind it.
assistantRouter.get('/assistant/habits', (req, res) => {
  const user = (req as AuthedRequest).user;
  res.json({
    lessons: learning.assistantLessons(user.id, true),
    corrections: habits.listCorrections(user.id),
    stats: habits.stats(user.id),
  });
});

assistantRouter.post('/assistant/end', (req, res) => {
  const user = (req as AuthedRequest).user;
  assistant.endSession(user.id);
  res.json({ ok: true });
});
