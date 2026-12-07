import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { none as noActions, reviewHint } from './actions.js';
import { createConsoleTrace } from './console-trace.js';
import { linkGroupOf } from './contact-links.js';
import { isPersona, lookupContact, respondToOf } from './core/allowlist.js';
import { CHANNEL_LABEL, channelOf } from './core/channel.js';
import { noFeedback } from './feedback.js';
import { createInvestigations } from './investigations.js';
import { fileLeaks, pickFiles } from './outbox.js';
import { noRequests } from './requests.js';
import { noRunLog } from './run-log.js';
import { createSim } from './sim.js';
import { contactKey, opaqueKey } from './topics.js';

// WhatsApp composing presence expires after ~10 s, so refresh it while "typing".
const COMPOSING_REFRESH_MS = 8000;
// A chat is archived into the topic memory once it has been quiet this long; with no cursor, catch-up starts this far back.
export const ARCHIVE_QUIET_MS = 3 * 60 * 1000;
// A held ack older than this at startup is stale (a long stop, a rollback and re-upgrade): dropped, never sent.
const HELD_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const CATCH_UP_MS = 30 * 24 * 60 * 60 * 1000;
// Messages per archivist run: a long backlog (first catch-up) goes in several runs, each one moving the cursor.
export const ARCHIVE_BATCH = 60;
const SHADOW_EVENT = '(sombra: borrador no enviado) ';

// A name identifies a contacts.json person only within its channel: WhatsApp keys stay the bare contactKey (the memory
// predates Telegram), Telegram ones are prefixed, so a WhatsApp and a Telegram "Rafa" never meet by name.
const nameKey = (jid, name) => (channelOf(jid) === 'telegram' ? `tg:${contactKey(name)}` : contactKey(name));
const opaqueOf = (jid) => opaqueKey(jid, channelOf(jid) === 'telegram' ? 'tg' : 'wa');
const isPerson = (contacts, jid) => !!lookupContact(contacts, jid) && lookupContact(contacts, jid).type !== 'group';

// Person key of a private jid: a contacts.json person by name within its channel, anyone else opaque (by jid). A linked jid
// (contact-links.js) takes its group's key: the WhatsApp contacts.json member's (keeps its memory), else the first member's.
export function personKey(jid, contacts, links = []) {
  const own = (j) => (isPerson(contacts, j) ? nameKey(j, lookupContact(contacts, j).name) : opaqueOf(j));
  const g = linkGroupOf(links, jid);
  return own(g ? g.jids.find((j) => channelOf(j) === 'whatsapp' && isPerson(contacts, j)) ?? g.jids[0] : jid);
}

// One memory key per chat: a group's jid; for a private chat, the first contacts.json (then memory-only) jid of the same
// person (personKey: phone + LID with the same name, or an explicit link), a WhatsApp one first. A memory-only chat is never
// merged by its name, only by a link. contacts.json wins over memory-chats.json. Also used by seed-memory.js.
// -> { jid, name, kind } | null
export function canonicalChat(jid, contacts, memory = [], links = []) {
  const c = lookupContact(contacts, jid) ?? lookupContact(memory, jid);
  if (!c) return null;
  if (c.type === 'group' || c.kind === 'group') return { jid: c.jid, name: c.name, kind: 'group' };
  const key = personKey(c.jid, contacts, links);
  const same = [...contacts, ...memory].filter((p) => p.type !== 'group' && p.kind !== 'group' && personKey(p.jid, contacts, links) === key);
  return { jid: (same.find((p) => channelOf(p.jid) === 'whatsapp') ?? same[0]).jid, name: c.name, kind: 'private' };
}

// [{ name, key }] the archivist may add as participants: contacts.json people and respondTo members, then memory-only private
// chats. An equal name on the same channel keeps the first (contacts.json over memory-only); across channels both stay, so
// a name two unlinked people share resolves to nobody (topics.js). Also used by seed-memory.js.
export function knownPeopleOf(contacts, memory = [], links = []) {
  const seen = new Set();
  return [
    ...contacts.filter((c) => c.type !== 'group').map((p) => ({ jid: p.jid, name: p.name, key: personKey(p.jid, contacts, links) })),
    ...contacts.flatMap((g) => (g.respondTo ?? []).map((m) => ({ jid: m.jids?.[0] ?? g.jid, name: m.name }))).map((m) => ({ ...m, key: nameKey(m.jid, m.name) })),
    ...memory.filter((m) => m.kind === 'private' && !lookupContact(contacts, m.jid)).map((m) => ({ jid: m.jid, name: m.name, key: personKey(m.jid, contacts, links) })),
  ].filter((p) => !seen.has(`${channelOf(p.jid)}:${contactKey(p.name)}`) && seen.add(`${channelOf(p.jid)}:${contactKey(p.name)}`))
    .map(({ name, key }) => ({ name, key }));
}

// First batch of a time-sorted backlog, cut at a timestamp boundary: the next run reads only at > cursor, so a tie split
// across two batches would be lost. A tie longer than max goes whole.
export function takeBatch(sorted, max) {
  if (sorted.length <= max) return sorted;
  const edge = sorted[max].at;
  const cut = sorted.findIndex((e) => e.at === edge);
  return cut > 0 ? sorted.slice(0, cut) : sorted.filter((e) => e.at === edge);
}

// WA / TG: every self-chat line about a chat says which channel it came from.
const via = (jid) => CHANNEL_LABEL[channelOf(jid)];

const fmtHandoff = (jid, contact, h) =>
  [
    `HANDOFF · ${via(jid)} · ${contact.name}`,
    `type: ${h.type}`,
    `blocking: ${h.blocking}`,
    ...Object.entries(h.fields ?? {})
      .filter(([k]) => k !== 'type' && k !== 'blocking')
      .map(([k, v]) => `${k}: ${v}`),
  ].join('\n');

// A delivered handoff worth remembering (identity: never; feature-request: remembered as the request).
const handoffEvent = (h, bubbles) => h && h.type !== 'identity' && h.type !== 'feature-request' && bubbles.length;
const fmtHandoffEvent = (h, bubbles, shadow) => `handoff ${h.type}: ${h.fields?.summary ?? h.type}; ${shadow ? 'borrador' : 'respondimos'}: ${bubbles.join(' / ')}`;

const fmtImplement = (i) => `IMPLEMENT: ${i.summary}\nspec:\n${i.spec}`;

// tag: 'sombra' | 'descartado' -> "[sombra · TG] → Rafa:".
const fmtDraft = (tag, jid, contact, { bubbles, handoff, implement }) =>
  [
    `[${tag} · ${via(jid)}] → ${contact.name}:`,
    ...bubbles,
    ...(handoff ? [fmtHandoff(jid, contact, handoff)] : []),
    ...(implement ? [fmtImplement(implement)] : []),
  ].join('\n\n');

// What an auto-approval contact hears when the approval did not happen (same as the skill's approval ack).
const cannedAck = (contact) => (contact.register === 'usted' ? 'Buen dia, lo checo' : 'Buen dia, va lo checo');
// The directive's ids as one label ("X-27, X-28"), or null when it was malformed.
const folioList = (approve) => approve.folios?.join(', ') ?? null;

// /grupos: every group the owner is in, to fill contacts.json (group jid, respondTo jids).
const fmtGroups = (groups) => {
  const list = Object.values(groups ?? {});
  if (!list.length) return 'no estoy en ningun grupo';
  return list.map((g) => [
    `${g.subject} · ${g.id}`,
    ...(g.participants ?? []).map((p) => `  - ${p.id}${p.phoneNumber ? ` · ${p.phoneNumber}` : ''}${p.lid ? ` · ${p.lid}` : ''}`),
  ].join('\n')).join('\n\n');
};

// A work-run proposal (store.js proposals), as posted to the self-chat.
const fmtProposal = (p) => [
  `${p.shadow ? '[sombra] ' : ''}PROPUESTA ${p.id} · ${p.contact}`,
  `Qué: ${p.what}`,
  `Por qué: ${p.why}`,
  `Pasos: ${p.steps}`,
  `Riesgo: ${p.risk ?? '(no indicado)'}`,
  `Mensaje al contacto: ${p.message}`,
  ...(p.files ? [`Archivos: ${p.files}`] : []),
  '',
  `Responde /propuesta si ${p.id} para aprobarla o /propuesta no ${p.id} para descartarla.`,
].join('\n');
const PROPOSAL_LABEL = {
  pending: 'pendiente', approved: 'aprobada', rejected: 'descartada', running: 'en ejecución', done: 'ejecutada', partial: 'ejecutada a medias',
  failed: 'fallida', unknown: 'en estado desconocido',
};
const PROPOSAL_USAGE = 'uso: /propuesta (lista las pendientes), /propuesta <n> (su estado), /propuesta si <n> (la aprueba y la ejecuta), /propuesta no <n> (la descarta)';
const fileNames = (paths) => (paths?.length ? paths.map((f) => basename(f)).join(', ') : '(ninguno)');
// /propuesta <n> of a proposal no longer pending.
const fmtProposalStatus = (p) => [
  `PROPUESTA ${p.id} · ${p.contact} · ${PROPOSAL_LABEL[p.status] ?? p.status}`,
  `Qué: ${p.what}`,
  ...(p.report ? [`Reporte:\n${p.report}`] : []),
  ...(p.outputFiles ? [`Archivos: ${fileNames(p.outputFiles)}`] : []),
].join('\n');

const SECRET_ALERT = 'ALERT · outbound message blocked: it matched a secret pattern. Nothing was sent; check the agent run.';

// health: () => Promise<health results> (see health.js); leaks: (text) => boolean (see secrets.js);
// topics: cross-chat topic memory (see topics.js), recalled for every reply run; archivist: turns each feeding chat's new
// messages (+ bridge events) into topic ops (see archivist.js); memoryChats: { list() } chats that only feed the memory
// (see memory-chats.js), never answered. Every contacts.json chat feeds it too. seenChats: { record() } registry of the
// chats in neither list (see seen-chats.js), so the portal can offer them; never their text.
// trace: console tracer of every reply run (see console-trace.js), stdout only; silent by default.
// notify: macOS alert for blocking events (see notify.js), real contacts only; no-op by default.
// runLog: durable record of every agent run, real and sim (see run-log.js); no-op by default.
// actions: the ActionAdapter behind an agent `APPROVE:` directive (config actions, see actions.js); refuses by default.
// feedback: draft vs what the owner really sent, per chat (see feedback.js); no-op by default.
// learner: the /aprender self-chat command (see learn.js), handle(arg, say) -> reply text.
// requests: Peticiones store (see requests.js); a feature-request handoff creates or merges one. No-op by default.
// portalLink: () => the portal login link (carries the portal token) or null without a tunnel; for the /portal command.
// stageLock(fn): mutex shared with the Peticiones pipeline (pipeline.js), so a job and a request never push stage together.
// hasInfra(contact): its tenant has knowledge.tenants.<t>.infra (investigations.js); preflight: the AWS credential check.
// log: short console lines (group silences, unknown group members).
// profile: the owner (config profile): tag is the persisted author of the owner's messages, tag.toLowerCase() their person key.
// workspace: config workspace (its root is trimmed from /simular trace paths; an execution run's cwd).
// outboxDir: state/outbox, where an execution run writes the contact's files (<dir>/<proposal id>/, see outbox.js).
// saveDocument: media-store.js save, so a file sent to a contact is recorded like the owner's own document.
export function createBridge({
  profile, workspace, wa, store, agent, clock, contacts, selfJid, core, health, leaks, topics, archivist, memoryChats = { list: () => [] }, contactLinks = { list: () => [] }, seenChats = { record() {} }, trace = createConsoleTrace({ log: () => {} }), notify = () => {}, runLog = noRunLog,
  actions = noActions(), feedback = noFeedback,
  learner = { handle: async () => 'aprendizaje no configurado' }, portalLink = () => null, requests = noRequests, stageLock = (fn) => fn(), log = console.log,
  hasInfra = () => false, preflight, outboxDir, saveDocument = async () => null,
}) {
  const OWNER = profile.tag;
  const ownerKey = OWNER.toLowerCase();
  const RESERVED_AUTHORS = new Set([OWNER, 'CONTACTO', 'BRIDGE']);
  // Each bump uses the delay set right before it, so its due time can be persisted (restored on restart).
  let nextDelay = 0;
  const debouncer = core.createDebouncer({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    delayMs: () => nextDelay,
  });
  const unread = new Map(); // jid -> message keys to mark read when we answer
  const releasingHeld = new WeakSet(); // held entries with a release in progress
  const busy = new Set(); // jids with a reply run in flight
  const triggers = new Map(); // group jid -> latest respondTo message { key, message }, quoted by the reply
  const spoke = new Map(); // group jid -> count of messages from anyone outside respondTo (the owner included)
  const asked = new Map(); // jid -> count of messages that schedule a reply (contact, or a respondTo member)
  const strangers = new Set(); // group members already logged as not in respondTo
  const notes = new Map(); // jid -> the owner's note (portal "Pedir info") for the next reply run, used once
  let jobRunning = false;
  let executing = null; // { id, done: Promise } of the one execution run in flight

  // Every self-chat message passes the secret guard too (say). Its id is recorded so an echo is never read as the owner's input.
  const post = (text) => wa.sendText(selfJid, text)
    .then((id) => store.addSentId(id))
    .catch((e) => console.error('self-chat send failed:', e.message));
  const say = (text) => post(leaks(text) ? SECRET_ALERT : text);
  const msUntilOpening = () => {
    const now = clock.now();
    return core.nextOpening(now, profile) - now + core.replyDelayMs();
  };
  const sim = createSim({
    profile, contacts, agent, health, parse: (text) => core.parseAgentOutput(text, { idPattern: actions.idPattern }), parseJob: core.parseJobOutput, say, recall: (c, text) => recallTopics(c.jid, c.name, text), trace, runLog,
    now: () => clock.now().getTime(), isLocked: () => store.getState().locked, root: workspace?.root,
  });
  const investigations = createInvestigations({
    agent, parse: (text, opts) => core.parseAgentOutput(text, { idPattern: actions.idPattern, ...opts }), say, notify, trace, runLog,
    send: (jid, bubbles) => sendBubbles(jid, bubbles), paused: () => !!store.getState().paused, hasInfra, transcriptOf: (jid) => store.getTranscript(jid), preflight, log, onWork: (i, out, run) => workDone(i, out, run),
    onWorkFailed: (i) => releaseHeld(i.jid, i.contact),
    askedOf: (jid) => asked.get(jid) ?? 0,
    openRequestsOf: (jid) => requests.open(jid, { shadow: shadowFor(jid) }),
    askedSeq: (jid) => lastAskSeq(contactOf(jid), store.getTranscript(jid)),
  });
  const contactOf = (jid) => core.lookupContact(contacts, jid);
  const memoryChatOf = (jid) => (contactOf(jid) ? null : core.lookupContact(memoryChats.list(), jid)); // contacts.json wins
  const people = contacts.filter((c) => c.type !== 'group');
  // Persona chats never feed the topic memory (archive, events, catch-up) nor the learning pairs.
  const chatOf = (jid) => (isPersona(contactOf(jid)) ? null : canonicalChat(jid, contacts, memoryChats.list(), contactLinks.list()));
  const feedbackOf = (jid) => (isPersona(contactOf(jid)) ? noFeedback : feedback);
  // contacts.json `anyHour: true`: that chat ignores profile.hours.
  const inHours = (jid) => !!contactOf(jid)?.anyHour || core.isWithinHours(clock.now(), profile);
  // contacts.json `live: true`: that chat runs as if shadow were off (trial one chat live while the rest stays in shadow).
  const shadowFor = (jid) => !!store.getState().shadow && !contactOf(jid)?.live;
  // Every jid of the chat's person (contacts.json, memory-only, linked): its history is archived as one chat.
  const jidsOf = (chat) => {
    if (chat.kind === 'group') return [chat.jid];
    const links = contactLinks.list();
    const key = personKey(chat.jid, contacts, links);
    const jids = [...people, ...memoryChats.list().filter((m) => m.kind === 'private')].map((p) => p.jid).concat(links.flatMap((g) => g.jids));
    return [...new Set(jids.filter((j) => personKey(j, contacts, links) === key))];
  };
  const alertIncident = (job, contact, reason) => notify({
    title: 'wha-me: bridge bloqueado',
    message: `${reason} · ${contact?.name ?? job.jid}: ${job.implement.summary}`,
    key: `incident:${job.jid}:${job.implement.summary}`,
  });
  // Shadow is for watching the agent: no human-like delay and no business-hours wait (nothing reaches the contact).
  const replyDelay = (jid) => (shadowFor(jid) ? core.shadowDelayMs() : isPersona(contactOf(jid)) ? core.personaDelayMs() : core.replyDelayMs());
  const ownerActive = (jid) => core.isOwnerActive(store.getLastManualFromMeAt(jid), clock.now());
  // The newest message that schedules a reply (a group: a respondTo member's), by arrival seq (store.js), never WhatsApp
  // time: a late message can carry an older one. Compared with store.getAnswered(jid): newer = something the contact wrote
  // that no delivered answer covered yet. -> seq; Infinity when unknown (an entry stored before the seq, or none left: the
  // transcript keeps 30 entries and banter can push the trigger out): never counts as answered, and marks nothing.
  const lastAskSeq = (contact, transcript) => {
    const e = transcript.findLast(contact?.type === 'group' ? (x) => x.respondTo : (x) => x.author === 'CONTACTO');
    return e?.seq ?? Infinity;
  };

  // --- topic memory ---
  const archiveTimers = new Map(); // chat key -> quiet timer
  const events = new Map(); // chat key -> bridge events waiting for the chat's next archive batch
  const queued = new Set();
  let archiving = Promise.resolve(); // one archive run at a time, globally

  // Recall is by person key (name: the asking group member's, else unused): an equal name on another channel is someone else.
  function recallTopics(jid, name, text) {
    try {
      const chat = chatOf(jid);
      const person = chat?.kind === 'private' ? personKey(jid, contacts, contactLinks.list()) : nameKey(jid, name ?? '');
      return topics.recall({ person, chat, text, now: clock.now().getTime() });
    } catch (e) {
      console.error('topics recall failed:', e.message);
      return [];
    }
  }

  // Every stored message (contact, member, the owner, our bubbles) re-arms its chat's quiet timer.
  function append(jid, entry) {
    store.appendTranscript(jid, entry);
    touchArchive(jid);
  }

  function touchArchive(jid) {
    const chat = chatOf(jid);
    if (!chat) return;
    clock.clearTimer(archiveTimers.get(chat.jid));
    archiveTimers.set(chat.jid, clock.setTimer(() => { archiveTimers.delete(chat.jid); return queueArchive(chat.jid); }, ARCHIVE_QUIET_MS));
  }

  // What happened to the contact because of the bridge, for the archivist. Shadow drafts too, flagged.
  // ponytail: kept in memory; lost on restart if the chat was not archived before. Persist them if that matters.
  function remember(jid, text) {
    const chat = chatOf(jid);
    if (!chat) return;
    const entry = { author: 'BRIDGE', name: 'bridge', person: 'bridge', text: `${shadowFor(jid) ? SHADOW_EVENT : ''}[evento] ${text}`, at: clock.now().getTime() };
    events.set(chat.jid, [...(events.get(chat.jid) ?? []), entry]);
    touchArchive(jid);
  }

  function queueArchive(key) {
    if (!queued.has(key)) {
      queued.add(key);
      archiving = archiving.then(() => { queued.delete(key); return archiveChat(key); });
    }
    return archiving;
  }

  const knownPeople = () => knownPeopleOf(contacts, memoryChats.list(), contactLinks.list());

  // Archive identity of a history entry, from jids only (names are labels): the owner; the bridge's own bubbles; a private
  // chat's person (personKey); a respondTo member; a group sender whose jid is a contact, linked, or any group's respondTo
  // member; else opaque. Names count only within the sender's channel.
  function personOf(chat, e) {
    if (e.author === OWNER) return e.bot ? 'bridge' : ownerKey;
    const links = contactLinks.list();
    if (chat.kind === 'private') return personKey(chat.jid, contacts, links);
    if (e.respondTo) return nameKey(e.by ?? chat.jid, e.author);
    if (!e.by) return opaqueKey(e.author, 'anon'); // legacy entry: only a display name
    if (core.lookupContact(people, e.by) || linkGroupOf(links, e.by)) return personKey(e.by, contacts, links);
    const m = contacts.map((g) => respondToOf(g, [e.by])).find(Boolean);
    return m ? nameKey(e.by, m.name) : opaqueOf(e.by);
  }

  // The chat's full history after its cursor (all its jids) + pending events -> archivist. The cursor only moves on success.
  // Runs regardless of shadow/paused/hours. Never throws.
  async function archiveChat(key) {
    const chat = chatOf(key);
    if (!chat) return;
    let run;
    try {
      const since = topics.cursor(chat.jid) ?? clock.now().getTime() - CATCH_UP_MS;
      const all = jidsOf(chat).flatMap((j) => store.getHistory(j)).filter((e) => !e.kind && e.at > since).sort((a, b) => a.at - b.at);
      const msgs = takeBatch(all, ARCHIVE_BATCH);
      const evs = events.get(chat.jid) ?? [];
      const name = (e) => (e.author === OWNER ? (e.bot ? 'bridge' : ownerKey) : e.author === 'CONTACTO' ? chat.name : e.author);
      const entries = [...msgs.map((e) => ({ author: e.author, name: name(e), person: personOf(chat, e), text: e.text, at: e.at })), ...evs]
        .sort((a, b) => a.at - b.at);
      if (!entries.length) return;
      run = runLog.start({ kind: 'archive', mode: 'real', contact: { name: chat.name } });
      const r = await archivist.archive({ chat, entries, knownPeople: knownPeople() });
      run.event({ kind: 'result', costUsd: r.costUsd ?? null, model: 'haiku' });
      if (r.error) throw new Error(r.error);
      events.set(chat.jid, (events.get(chat.jid) ?? []).filter((e) => !evs.includes(e)));
      if (msgs.length) topics.setCursor(chat.jid, msgs.at(-1).at);
      run.finish({ outcome: 'archived', decision: { applied: r.applied, rejected: r.rejected.length } });
      if (all.length > msgs.length) queueArchive(chat.jid); // rest of the backlog
    } catch (e) {
      run?.fail(e);
      log(`archive ${chat.name} failed (retries on its next message or restart): ${e.message}`);
    }
  }

  // Startup: every feeding chat (contacts.json + memory-only) catches up from its cursor.
  function catchUpArchive() {
    const keys = new Set([...contacts, ...memoryChats.list()].map((c) => chatOf(c.jid)?.jid).filter(Boolean));
    for (const key of keys) queueArchive(key);
    return drain();
  }

  // Resolves once the archive queue is empty, including runs queued meanwhile.
  async function drain() {
    let p;
    do { p = archiving; await p; } while (p !== archiving);
  }

  async function handleMessage(msg) {
    if (!msg.text) return;
    if (msg.chatJid === selfJid) {
      if (store.isSentId(msg.id)) return;
      const text = msg.text.trim();
      if (/^\/simular(\s|$)/i.test(text)) return sim.start(text.slice('/simular'.length).trim());
      if (/^\/aprender(\s|$)/i.test(text)) return say(await learner.handle(text.slice('/aprender'.length).trim().toLowerCase(), say));
      if (/^\/investigar(\s|$)/i.test(text)) {
        const r = await investigations.handle(text.slice('/investigar'.length).trim().toLowerCase());
        return r && say(r);
      }
      if (/^\/propuesta(\s|$)/i.test(text)) return say(proposalCommand(text.slice('/propuesta'.length).trim().toLowerCase()));
      if (/^\/grupos$/i.test(text)) return say(await wa.fetchGroups().then(fmtGroups, (e) => `ERROR /grupos: ${e.message}`));
      // The one self-chat post exempt from the secret guard: the login link carries the portal token on purpose.
      if (/^\/portal$/i.test(text)) {
        const link = portalLink();
        return link ? post(`Portal (válido hasta que cierres el túnel):\n${link}`) : say('no hay túnel; corre npm run tunnel');
      }
      if (msg.text.startsWith('/')) await command(text);
      else if (sim.active()) await sim.message(msg.text);
      return;
    }
    const jid = msg.chatJid;
    const contact = contactOf(jid);
    if (!contact) return memoryOnly(msg);
    if (contact.type === 'group') return groupMessage(contact, msg);
    if (msg.fromMe) {
      if (store.isSentId(msg.id)) return;
      store.setLastManualFromMeAt(jid, msg.timestamp);
      append(jid, { author: OWNER, text: msg.text, at: msg.timestamp });
      feedbackOf(jid).manual(jid, msg.text, msg.timestamp);
      debouncer.cancel(jid);
      store.clearPending(jid);
      store.clearHeld(jid); // the owner answers: a held ack would repeat them
      unread.delete(jid);
      return;
    }
    append(jid, { author: 'CONTACTO', text: msg.text, at: msg.timestamp });
    feedbackOf(jid).contact(jid, msg.timestamp);
    asked.set(jid, (asked.get(jid) ?? 0) + 1);
    unread.set(jid, [...(unread.get(jid) ?? []), msg.key]);
    schedule(jid, replyDelay(jid));
  }

  // pushName is set by the member: never let it pose as one of the reserved authors.
  const memberName = (msg) => (RESERVED_AUTHORS.has(msg.pushName) ? null : msg.pushName) || 'MIEMBRO';

  // A memory-only chat: stored for the archivist, nothing else (no reply, handoff, feedback, unread or debounce).
  // A chat in neither list only lands in the seen-chats registry (its pushName is ours when fromMe).
  function memoryOnly(msg) {
    const chat = memoryChatOf(msg.chatJid);
    if (!chat) return seenChats.record({ jid: msg.chatJid, name: msg.fromMe ? null : msg.pushName, kind: 'private', at: msg.timestamp });
    if (msg.fromMe && store.isSentId(msg.id)) return;
    const author = msg.fromMe ? OWNER : chat.kind === 'group' ? memberName(msg) : 'CONTACTO';
    append(msg.chatJid, { author, ...(author !== OWNER && chat.kind === 'group' && { by: msg.participant }), text: msg.text, at: msg.timestamp });
  }

  // Every member's message goes to the transcript; only a respondTo member schedules a reply, anyone else
  // (a teammate or the owner) cancels the pending one: the team already answered. In a persona group only the owner does.
  function groupMessage(group, msg) {
    const jid = msg.chatJid;
    if (msg.fromMe && store.isSentId(msg.id)) return;
    const member = msg.fromMe ? null : respondToOf(group, msg.participantIds);
    if (!member) {
      append(jid, msg.fromMe ? { author: OWNER, text: msg.text, at: msg.timestamp } : { author: memberName(msg), by: msg.participant, text: msg.text, at: msg.timestamp });
      if (msg.fromMe) {
        store.setLastManualFromMeAt(jid, msg.timestamp);
        feedbackOf(jid).manual(jid, msg.text, msg.timestamp);
      } else if (!strangers.has(msg.participant)) {
        strangers.add(msg.participant);
        log(`group ${group.name}: ${(msg.participantIds ?? []).join(' / ')} (${msg.pushName ?? 'sin nombre'}) is not in respondTo`);
      }
      if (!msg.fromMe && isPersona(group)) return; // banter: friends talking is context, not the team answering
      spoke.set(jid, (spoke.get(jid) ?? 0) + 1);
      debouncer.cancel(jid);
      store.clearPending(jid);
      store.clearHeld(jid);
      unread.delete(jid);
      triggers.delete(jid);
      return;
    }
    append(jid, { author: member.name, by: msg.participant, text: msg.text, at: msg.timestamp, respondTo: true });
    feedbackOf(jid).contact(jid, msg.timestamp);
    asked.set(jid, (asked.get(jid) ?? 0) + 1);
    unread.set(jid, [...(unread.get(jid) ?? []), msg.key]);
    triggers.set(jid, { key: msg.key, message: msg.message });
    schedule(jid, replyDelay(jid));
  }

  // One pending reply per chat (debounce, next opening, or retry), persisted in the store.
  function schedule(jid, ms) {
    nextDelay = ms;
    store.setPending(jid, clock.now().getTime() + ms);
    debouncer.bump(jid, () => fire(jid));
  }

  const defer = (jid) => schedule(jid, msUntilOpening());

  async function fire(jid) {
    const due = store.getPending()[jid];
    try {
      await reply(jid);
    } catch (e) {
      await say(`ERROR reply · ${contactOf(jid)?.name ?? jid}\n${e.message}`);
    } finally {
      // Cleared only after the run, so a crash mid-run is restored on restart; a reschedule meanwhile keeps its new due.
      if (store.getPending()[jid] === due) store.clearPending(jid);
    }
  }

  async function restorePending() {
    const now = clock.now().getTime();
    // An execution cut by a restart may have run in part: never re-run, the owner checks by hand.
    for (const p of store.getProposals().filter((x) => x.status === 'running')) {
      store.updateProposal(p.id, { status: 'unknown', finishedAt: now });
      await say(`EJECUCIÓN ${p.id} quedó en estado desconocido tras un reinicio; revisa a mano`);
    }
    // A held ack outlived its work run (in memory, lost to the restart): nothing else will answer that batch, unless its
    // reply is still pending (it re-runs below and answers it). Stale (a long stop, a rollback; no time = older format): dropped.
    for (const [jid, held] of Object.entries(store.getAllHeld())) {
      const contact = contactOf(jid);
      if (!contact || store.getPending()[jid] !== undefined) { store.clearHeld(jid); continue; }
      if (!held.at || now - held.at > HELD_MAX_AGE_MS) {
        store.clearHeld(jid, held);
        await say(`acuse pendiente descartado · ${contact.name}: llevaba más de ${HELD_MAX_AGE_MS / 3_600_000} h guardado`);
        continue;
      }
      await say(`TRABAJO interrumpido por un reinicio · ${contact.name}: le mando el acuse pendiente`);
      try {
        await releaseHeld(jid, contact);
      } catch (e) {
        await say(`ERROR deliver · ${contact.name}\n${e?.message ?? e}`);
      }
    }
    const names = [];
    for (const [jid, due] of Object.entries(store.getPending())) {
      const contact = contactOf(jid);
      if (!contact) { store.clearPending(jid); continue; }
      schedule(jid, Math.max(0, due - now)); // overdue -> fire now; reply() defers if out of hours
      names.push(contact.name);
    }
    if (names.length) await say(`restored pending replies: ${names.join(', ')}`);
  }

  async function reply(jid) {
    if (store.getState().paused) return;
    if (!shadowFor(jid) && !inHours(jid)) return defer(jid);
    // Shadow drafts even while the owner is in the chat: nothing reaches the contact, the owner sees what the agent would do.
    if (!shadowFor(jid) && ownerActive(jid)) return;
    if (busy.has(jid)) return schedule(jid, replyDelay(jid));

    const contact = contactOf(jid);
    // Everything the contact wrote is answered already (a work run's REPLY; a replay after a restart): nothing to do. A
    // portal note (askContact) always runs.
    if (!notes.has(jid) && lastAskSeq(contact, store.getTranscript(jid)) <= store.getAnswered(jid)) {
      log(`[${contact.name}] ya contestado: nada nuevo que responder`);
      return;
    }
    const group = contact.type === 'group';
    const persona = isPersona(contact);
    const spoke0 = spoke.get(jid) ?? 0;
    const asked0 = asked.get(jid) ?? 0;
    let out;
    let raw;
    let t;
    let run;
    let transcript;
    let results;
    let recalled;
    let note;
    let covers; // the newest message this run reads: what its answer covers
    let label = contact.name;
    busy.add(jid);
    try {
      results = persona ? [] : await health(); // a persona run gets no health, topics or work data
      transcript = store.getTranscript(jid); // read after the health check, as before: it can take seconds
      covers = lastAskSeq(contact, transcript);
      const asking = group ? (e) => e.respondTo : (e) => e.author === 'CONTACTO';
      const inbound = transcript.slice(transcript.findLastIndex((e) => !asking(e)) + 1).map((e) => e.text);
      if (group) label = `${contact.name} (grupo, responde a ${transcript.findLast(asking)?.author ?? '?'})`;
      t = trace.turn({ mode: 'real', contact, jid, inbound });
      run = runLog.start({ kind: 'reply', mode: 'real', contact, jid });
      recalled = persona ? [] : recallTopics(jid, group ? transcript.findLast(asking)?.author : contact.name, inbound.join('\n'));
      t.memory(recalled);
      t.health(results);
      const onEvent = (e) => { t.event(e); run.event(e); };
      note = notes.get(jid);
      notes.delete(jid);
      const openRequests = requests.open(jid, { shadow: shadowFor(jid) });
      raw = await agent.runReply({ contact, transcript, health: results, topics: recalled, openRequests, onEvent, ...(note && { note }) });
      out = core.parseAgentOutput(raw, { idPattern: actions.idPattern });
      if (out.ignoredProposals) log(`[${contact.name}] PROPOSE ignorado (${out.ignoredProposals}): solo vale en una corrida de trabajo`);
      // A persona may only REPLY: anything else (handoff, implement, approve) is no reply at all.
      if (persona && (out.handoff || out.implement || out.approve)) out = { bubbles: [], handoff: null, implement: null, approve: null };
    } catch (e) {
      t?.decision({ error: e });
      run?.fail(e);
      throw e;
    } finally {
      busy.delete(jid);
    }
    t.decision(out);
    // New messages arrived mid-run and a later run is scheduled with all of them: this run's output is stale.
    // (the owner writing after them cleared that run, so the draft still goes out as [descartado] below.)
    if ((asked.get(jid) ?? 0) !== asked0 && store.getPending()[jid] !== undefined) {
      log(`[${label}] superseded: llegaron mensajes nuevos durante la corrida`);
      run.finish({ result: raw, decision: out, outcome: 'superseded' });
      return;
    }
    // Its messages got answered while it ran (a work run's REPLY): that answer stands. The mark only dedups what reaches the
    // contact: everything else (handoffs and their alerts, petición, APPROVE, IMPLEMENT) still goes through act()'s checks,
    // quiet: no bubbles at all (a failed APPROVE's canned ack would repeat that answer too). No work run, no feedback.
    if (!note && covers <= store.getAnswered(jid)) {
      log(`[${label}] ya contestado mientras corría: solo sus acciones`);
      let outcome;
      try {
        outcome = await act(jid, contact, { ...out, bubbles: [] }, run, { label, teamSpoke: () => (spoke.get(jid) ?? 0) !== spoke0, quiet: true });
      } catch (e) {
        run.fail(e);
        throw e;
      }
      run.finish({ result: raw, decision: out, outcome });
      return;
    }
    // A work run will answer this batch: the reply run's ack would be a second message repeating it. act() holds it instead.
    const { delegated, busy: activeRun } = investigations.planWork({ jid, contact, handoff: out.handoff, covers });
    let outcome;
    try {
      outcome = await act(jid, contact, out, run, { label, teamSpoke: () => (spoke.get(jid) ?? 0) !== spoke0, delegated, covers });
    } catch (e) {
      run.fail(e);
      throw e;
    }
    run.finish({ result: raw, decision: out, outcome });
    // A held ack is not the agent staying silent: feedback.js would pair it as `missed`.
    if (!delegated) feedbackOf(jid).draft({ runId: run.id, jid, contact, out, outcome, transcript });
    // No run of its own (one was active, or took the chat meanwhile): the held ack waits for the running one, which answers
    // this batch too (investigations.js relaunch) or releases it; none left running -> it goes out now.
    if (!investigations.maybeStart({ jid, contact, handoff: out.handoff, health: results, topics: recalled, busy: activeRun }) && delegated && !investigations.isRunning(jid)) await releaseHeld(jid, contact);
  }

  // What happens to a parsed reply; resolves its run-log outcome.
  // label: the contact name, or for a group its name + who triggered; teamSpoke: someone outside respondTo wrote meanwhile.
  // delegated: a work run answers this batch; the final bubbles (after any APPROVE fallback) are held for it (releaseHeld).
  // covers: the newest message the answer covers (lastAskSeq), marked answered once all of it reached the contact.
  // quiet: its batch is answered already; actions only, nothing reaches the contact (not even a canned ack).
  async function act(jid, contact, out, run, { label = contact.name, teamSpoke = () => false, delegated = false, covers, quiet = false } = {}) {
    let { bubbles, handoff } = out;
    const shown = delegated ? { ...out, bubbles: [] } : out;
    const { implement, approve } = out;
    // Nothing to say = the agent judged it needs no answer (group or 1:1): no draft, no message.
    if (!bubbles.length && !handoff && !implement && !approve) {
      log(`[${contact.name}] silencio: nada que responder`);
      return quiet ? 'answered' : 'silent';
    }
    // The agent's own blocking judgment (e.g. an incident) always vetoes an APPROVE in the same run.
    const veto = approve && handoff?.blocking ? `el agente marcó el caso como bloqueante (${handoff.type})` : null;
    // Persisted for the portal before any early return, shadow drafts included (never for /simular: the sim has no store).
    if (handoff) store.addHandoff(jid, { type: handoff.type, blocking: handoff.blocking, summary: handoff.fields?.summary ?? '', at: clock.now().getTime(), shadow: shadowFor(jid) });
    // Peticiones: shadow too (flagged), even if the draft is discarded below; never for /simular.
    await registerRequest(jid, contact, handoff);
    if (handoff?.blocking) {
      const summary = handoff.fields?.summary || handoff.type;
      notify({ title: 'wha-me: necesitas intervenir', message: `${shadowFor(jid) ? '(sombra) ' : ''}${contact.name}: ${summary}`, key: `handoff:${jid}:${handoff.type}:${summary}` });
    }

    if (shadowFor(jid)) {
      if (delegated && bubbles.length) store.setHeld(jid, bubbles, clock.now().getTime());
      await say(fmtDraft('sombra', jid, { ...contact, name: label }, shown));
      if (handoffEvent(handoff, shown.bubbles)) remember(jid, fmtHandoffEvent(handoff, shown.bubbles, true));
      if (implement && contact.canTriggerImplementation) remember(jid, `implementación pendiente: ${implement.summary}`);
      if (approve) {
        const refused = veto ?? actions.precheck(contact, approve);
        await say(refused ? `[sombra · ${via(jid)}] no aprobaría ${folioList(approve) ?? '(folio inválido)'}: ${refused}` : `[sombra · ${via(jid)}] aprobaría ${folioList(approve)}`);
      }
      return 'shadow';
    }

    // Re-check: the agent run takes minutes; the owner may have paused or written meanwhile, or hours may have closed.
    if (store.getState().paused || ownerActive(jid) || teamSpoke()) {
      await say(fmtDraft('descartado', jid, { ...contact, name: label }, shown));
      return 'discarded';
    }
    // Hours keep the agent from writing to contacts late; quiet writes nothing, and a deferred replay would skip it as answered.
    if (!quiet && !inHours(jid)) {
      defer(jid);
      return 'deferred';
    }
    // The agent's reply assumes the approval worked: it is only sent if it did; else the neutral ack + blocking handoff.
    if (veto) {
      // Handoff already persisted and alerted above; only the "ya quedó" reply must not go out.
      run.event({ kind: 'approval', status: 'refused', text: `no se aprobó ${folioList(approve) ?? 'la solicitud'}: ${veto}` });
      bubbles = [cannedAck(contact)];
    } else if (approve) {
      const r = await actions.approve({ contact, approve });
      // Notes even on a mid-way failure: those approvals already happened.
      for (const note of r.done ?? []) {
        run.event({ kind: 'approval', status: 'ok', text: note });
        await say(note);
      }
      if (!r.ok) {
        const summary = `no se aprobó ${folioList(approve) ?? 'la solicitud'} automáticamente: ${r.reason}`;
        run.event({ kind: 'approval', status: 'refused', text: summary });
        handoff = { type: 'approval', blocking: true, fields: { summary, next: (actions.reviewHint ?? reviewHint)(profile) } };
        bubbles = [cannedAck(contact)];
        store.addHandoff(jid, { type: 'approval', blocking: true, summary, at: clock.now().getTime(), shadow: false });
        notify({ title: 'wha-me: necesitas intervenir', message: `${contact.name}: ${summary}`, key: `handoff:${jid}:approval:${summary}` });
      }
    }
    if (quiet) bubbles = [];
    if (delegated && bubbles.length) {
      store.setHeld(jid, bubbles, clock.now().getTime());
      bubbles = [];
    }
    if (bubbles.length && !(await sendBubbles(jid, bubbles))) return 'blocked'; // secret guard: nothing sent
    if (handoff) await say(fmtHandoff(jid, contact, handoff));
    if (handoffEvent(handoff, bubbles)) remember(jid, fmtHandoffEvent(handoff, bubbles));
    if (implement) {
      if (contact.canTriggerImplementation) {
        enqueue({ jid, implement });
        remember(jid, `implementación pendiente: ${implement.summary}`);
      }
      else await say(`HANDOFF · ${via(jid)} · ${contact.name} (cannot trigger implementation)\n${fmtImplement(implement)}`);
    }
    // Marked once the whole answer is out and handled: a restart before this replays the reply (it may repeat text).
    if (bubbles.length) store.setAnswered(jid, covers);
    return bubbles.length ? 'sent' : 'no_reply';
  }

  // A finished work run (investigations.js) of an autonomous contact. It ran read-only: its REPLY goes out like a job's
  // (deliver: paused, hours, ownerActive; shadow: a draft), its handoff like act()'s, each PROPOSE becomes a pending proposal
  // for /propuesta. An APPROVE or IMPLEMENT would have an effect, so it is only logged.
  async function workDone({ n, jid, contact, covers }, out, run) {
    const { bubbles, handoff } = out;
    const shadow = shadowFor(jid);
    // The ack it answers, read before any await: it already left the active runs, so a newer batch's may land meanwhile.
    const ack = store.getHeld(jid);
    const effects = [out.approve && 'APPROVE', out.implement && 'IMPLEMENT'].filter(Boolean);
    if (effects.length) log(`[${contact.name}] trabajo ${n}: se ignora ${effects.join(' e ')} (corrida de solo lectura)`);
    if (handoff) {
      const summary = handoff.fields?.summary || handoff.type;
      store.addHandoff(jid, { type: handoff.type, blocking: handoff.blocking, summary: handoff.fields?.summary ?? '', at: clock.now().getTime(), shadow });
      if (handoff.blocking) notify({ title: 'wha-me: necesitas intervenir', message: `${shadow ? '(sombra) ' : ''}${contact.name}: ${summary}`, key: `handoff:${jid}:${handoff.type}:${summary}` });
    }
    // Persisted before anything is awaited or sent: a restart or a failed delivery must not lose them. Posted to the owner even
    // then (finally); the delivery error still propagates to the run's completion handler. A failed write only drops that proposal.
    const proposals = [];
    const unsaved = [];
    for (const f of out.proposals ?? []) {
      try {
        const p = store.addProposal({ jid, contact: contact.name, ...f, status: 'pending', createdAt: clock.now().getTime(), shadow });
        run.event({ kind: 'proposal', status: 'pending', text: `propuesta ${p.id}: ${p.what}` });
        proposals.push(p);
      } catch (e) {
        unsaved.push(`PROPUESTA no guardada · ${contact.name}: no pude guardar la propuesta "${String(f.what).split('\n')[0].slice(0, 120)}": ${e.message}`);
      }
    }
    try {
      // The batch it answered skips its reply run (answered mark): its own feature request is registered here.
      await registerRequest(jid, contact, handoff);
      // A delivered REPLY replaces the held ack; an empty REPLY releases it.
      if (!bubbles.length) await say(`TRABAJO ${n} · ${contact.name}: terminó sin respuesta para el contacto${ack && (await releaseHeld(jid, contact, ack)) === 'sent' ? '; le mandé el acuse pendiente' : ''}`);
      if (shadow) {
        if (bubbles.length && ack) store.clearHeld(jid, ack);
        if (bubbles.length || handoff) await say(fmtDraft('sombra', jid, contact, { bubbles, handoff, implement: null }));
      } else {
        // Its REPLY did not reach the contact: blocked -> the held ack (through the same guard) answers instead; withheld ->
        // nothing may reach them, that ack included; deferred -> kept, the opening's send clears it.
        const sent = await deliver(jid, contact, bubbles, [], undefined, covers, ack ?? null);
        if (sent === 'blocked' && ack) await releaseHeld(jid, contact, ack);
        else if (sent === 'withheld' && ack) store.clearHeld(jid, ack);
        if (handoff) await say(fmtHandoff(jid, contact, handoff));
      }
    } catch (e) {
      await say(`ERROR deliver · ${contact.name} (trabajo ${n})\n${e.message}`);
      throw e;
    } finally {
      for (const u of unsaved) await say(u);
      for (const b of out.badProposals ?? []) await say(`PROPUESTA inválida · ${contact.name}: ${b.error}; se descartó, no se ejecuta.\n${b.raw}`);
      for (const p of proposals) {
        await say(fmtProposal(p));
        notify({ title: 'wha-me: propuesta', message: `${shadow ? '(sombra) ' : ''}propuesta ${p.id} · ${contact.name}: ${p.what}`, key: `proposal:${p.id}` });
      }
    }
  }

  // /propuesta <arg> -> reply text.
  function proposalCommand(arg) {
    if (arg === '') {
      const open = store.getProposals().filter((p) => p.status === 'pending' || p.status === 'running');
      if (!open.length) return 'no hay propuestas pendientes';
      return ['propuestas pendientes:', ...open.map((p) => `${p.id} · ${p.contact} · ${p.what.split('\n')[0].slice(0, 120)}${p.status === 'running' ? ' · en ejecución' : ''}`)].join('\n');
    }
    const m = arg.match(/^(?:(si|sí|no)\s+)?(\d+)$/);
    if (!m) return PROPOSAL_USAGE;
    const id = Number(m[2]);
    const p = store.getProposals().find((x) => x.id === id);
    if (!p) return `no hay propuesta ${m[2]}; manda /propuesta para ver las pendientes`;
    if (!m[1]) return p.status === 'pending' ? fmtProposal(p) : fmtProposalStatus(p);
    if (p.status !== 'pending') return `la propuesta ${id} ya está ${PROPOSAL_LABEL[p.status] ?? p.status}`;
    if (m[1] === 'no') {
      store.setProposalStatus(id, 'rejected');
      return `listo, descarté la propuesta ${id} (${p.contact})`;
    }
    // ponytail: one execution in the whole bridge and no queue; the owner approves the next one again when it ends.
    if (executing) return `ya hay una ejecución en curso (propuesta ${executing.id}); vuelve a aprobar la ${id} cuando termine`;
    store.setProposalStatus(id, 'running');
    const contact = contactOf(p.jid) ?? { jid: p.jid, name: p.contact };
    const shadow = shadowFor(p.jid);
    const run = { id };
    run.done = execute(p, contact).catch((e) => {
      // Still running = it broke before or during the run: unknown, never retried. After it, the result already stands.
      if (store.getProposals().find((x) => x.id === id)?.status === 'running') store.updateProposal(id, { status: 'unknown', report: e.message, finishedAt: clock.now().getTime() });
      return say(`ERROR ejecución ${id} · ${contact.name}\n${e.message}`);
    }).finally(() => { executing = null; });
    executing = run;
    return [
      `${shadow ? '[sombra] ' : ''}EJECUTANDO ${id} · ${contact.name}: ${p.what.split('\n')[0].slice(0, 120)}`,
      ...(shadow ? ['El efecto es real; lo que va al contacto queda como borrador.'] : []),
      `Lo ves en vivo con: tail -f ~/Library/Logs/wha-me.log | grep "ejecuta ${contact.name}"`,
    ].join('\n');
  }

  // An approved proposal carried out (agent.js runExecution) with the owner's tools. Only RESULT done reaches the contact:
  // USER_MESSAGE through deliver() (shadow: a draft) and the outbox files that pass confinement and the secret guard.
  async function execute(p, contact) {
    const { id, jid } = p;
    const outbox = join(outboxDir, String(id));
    await mkdir(outbox, { recursive: true, mode: 0o700 });
    const t = trace.turn({ mode: 'ejecuta', contact, jid });
    const run = runLog.start({ kind: 'execution', mode: 'real', contact, jid });
    let raw;
    let out;
    try {
      const onEvent = (e) => { t.event(e); run.event(e); };
      raw = await agent.runExecution({ contact, proposal: p, outbox, onEvent });
      out = core.parseExecutionOutput(raw);
    } catch (e) {
      // Timeout, crash or unreadable output: the plan may have run in part. Never retried.
      t.decision({ error: e });
      run.fail(e);
      store.updateProposal(id, { status: 'unknown', report: e.message, finishedAt: clock.now().getTime() });
      notify({ title: 'wha-me: ejecución', message: `propuesta ${id} · ${contact.name} · unknown: ${e.message.slice(0, 200)}`, key: `execution:${id}` });
      return say(`EJECUCIÓN ${id} · ${contact.name} · unknown\n${e.message}\nRevisa a mano: pudo haber hecho cambios.`);
    }
    t.decision(out);
    const { files, dropped } = pickFiles(outbox, out.files);
    store.updateProposal(id, { status: out.result, report: out.report, outputFiles: files.map((f) => f.path), finishedAt: clock.now().getTime() });
    run.finish({ result: raw, decision: out, outcome: out.result });
    await say([
      `EJECUCIÓN ${id} · ${contact.name} · ${out.result}`, out.report, `Archivos: ${fileNames(files.map((f) => f.path))}`,
      ...(dropped.length ? ['Descartados:', ...dropped.map((d) => `${d.path} (${d.reason})`)] : []),
    ].join('\n'));
    if (out.result !== 'done') {
      notify({ title: 'wha-me: ejecución', message: `propuesta ${id} · ${contact.name} · ${out.result}: ${out.report.slice(0, 200)}`, key: `execution:${id}` });
      return;
    }
    const clean = [];
    for (const f of files) {
      if (await fileLeaks(f, leaks)) await say(`${SECRET_ALERT}\nArchivo: ${f.name} · To: ${contact.name}`);
      else clean.push(f);
    }
    if (shadowFor(jid)) {
      if (out.bubbles.length || clean.length) {
        const draft = fmtDraft('sombra', jid, contact, { bubbles: out.bubbles });
        await say(clean.length ? `${draft}\n\nArchivos: ${clean.map((f) => f.name).join(', ')}` : draft);
      }
      return;
    }
    await deliver(jid, contact, out.bubbles, clean);
  }

  // An outbox file to the contact, then recorded like a document the owner sent: media store (chat index) + transcript line.
  // A recording failure after the send says so: the contact already has the file, it must not look unsent.
  async function sendFile(jid, contact, f) {
    let buffer;
    let msgId;
    try {
      buffer = await readFile(f.path);
      msgId = await wa.sendDocument(jid, { buffer, fileName: f.name, mimetype: f.mimetype });
    } catch (e) {
      return say(`no envié ${f.name} a ${contact.name}: ${e.message}`);
    }
    const at = clock.now().getTime();
    try {
      store.addSentId(msgId);
      await saveDocument({ id: msgId, fileName: f.name, at, buf: buffer, chat: jid });
      append(jid, { author: OWNER, text: `[documento: ${f.name}]`, at });
    } catch (e) {
      await say(`envié ${f.name} a ${contact.name}, pero no lo pude registrar: ${e.message}`);
    }
  }

  // false = blocked by the secret guard or a canceled fallback (nothing sent).
  // The first bubble quotes the latest triggering group message, if any.
  // owned: the held ack this send answers (a work REPLY, captured before its awaits); null = none. Omitted: whatever is held.
  async function sendBubbles(jid, bubbles, held, owned) {
    const canceled = () => held && store.getHeld(jid) !== held;
    if (canceled()) return false;
    if (bubbles.some(leaks)) {
      await say(`${SECRET_ALERT}\nTo: ${contactOf(jid)?.name ?? jid}`);
      return false;
    }
    const keys = unread.get(jid);
    unread.delete(jid);
    let quoted = triggers.get(jid);
    triggers.delete(jid);
    if (keys?.length) await wa.markRead(keys);
    let first = true;
    for (const text of bubbles) {
      for (let left = core.typingMs(text); left > 0; left -= COMPOSING_REFRESH_MS) {
        await wa.sendPresence(jid, 'composing');
        await clock.sleep(Math.min(left, COMPOSING_REFRESH_MS));
      }
      if (first && canceled()) return false;
      const ack = first ? (owned === undefined ? store.getHeld(jid) : owned) : null; // the contact got an answer: that ack would repeat it
      const id = await (quoted ? wa.sendText(jid, text, { quoted }) : wa.sendText(jid, text));
      if (ack) store.clearHeld(jid, ack);
      first = false;
      quoted = null;
      store.addSentId(id);
      append(jid, { author: OWNER, bot: true, text, at: clock.now().getTime() }); // the agent's words, not the owner's
      await clock.sleep(core.bubbleGapMs());
    }
    return true;
  }

  // The owner replying from the portal: exactly like typing on their phone (no typing simulation), so it is their manual text for
  // activity, the transcript and the learning pairs; the ids are recorded so the fromMe echoes are ignored.
  async function sendManual(jid, bubbles) {
    if (bubbles.some(leaks)) return { ok: false, reason: 'un mensaje coincide con un patrón de secreto; no se envió nada' };
    return sendAsOwner(jid, bubbles.map((text) => [{ text }, () => wa.sendText(jid, text)]));
  }

  // A portal sticker: the same manual send. The text stays '[sticker]' (how wa.js labels one) for the agent and the learning
  // pairs; `sticker` (its store id, stickers.js) is extra, for the portal's chat view only. An image: no text secret guard.
  const sendManualSticker = (jid, buffer, sticker) => sendAsOwner(jid, [[{ text: '[sticker]', sticker }, () => wa.sendSticker(jid, buffer)]]);

  // sends: [{ text, sticker? } recorded in the transcript, () => message id].
  async function sendAsOwner(jid, sends) {
    // The self-chat (portal «Tú», e.g. to try a sticker): just sent, no contact activity. The ids are recorded so the echoes are
    // never read as the owner's commands (handleMessage skips sent ids before parsing). Only these portal sends land in the
    // self-chat's history, read by the portal alone: the self-chat is never a reply, archive or memory chat.
    if (jid === selfJid) {
      for (const [entry, send] of sends) {
        store.addSentId(await send());
        store.appendTranscript(jid, { author: OWNER, ...entry, at: clock.now().getTime() });
      }
      return { ok: true, sent: sends.length };
    }
    const group = contactOf(jid)?.type === 'group';
    debouncer.cancel(jid);
    store.clearPending(jid);
    triggers.delete(jid);
    const keys = unread.get(jid);
    unread.delete(jid);
    if (keys?.length) await wa.markRead(keys);
    for (const [entry, send] of sends) {
      store.setLastManualFromMeAt(jid, clock.now().getTime()); // set before sending: a run in flight is discarded
      const ack = store.getHeld(jid); // the owner answered: that held ack would repeat them
      const id = await send();
      if (ack) store.clearHeld(jid, ack);
      const at = clock.now().getTime();
      store.addSentId(id);
      append(jid, { author: OWNER, ...entry, at });
      feedbackOf(jid).manual(jid, entry.text, at);
      if (group) spoke.set(jid, (spoke.get(jid) ?? 0) + 1);
    }
    return { ok: true, sent: sends.length };
  }

  // Portal "Pedir info": a normal reply run now, whose prompt carries the owner's trusted note; it goes through reply() and
  // act(), so pause, shadow, hours, owner-active and the secret guard all apply.
  function askContact(jid, note) {
    if (!contactOf(jid)) throw new Error('chat no encontrado');
    notes.set(jid, note);
    schedule(jid, 0);
  }

  async function command(text) {
    const r = core.applyCommand(store.getState(), text);
    if (!r) return;
    store.setState(r.state);
    const simulating = /^\/estado$/i.test(text) && sim.active();
    await say(simulating ? `${r.reply}, simulando: ${simulating}` : r.reply);
    void processQueue();
  }

  function enqueue(job) {
    store.setJobs([...store.getJobs(), job]);
    void processQueue();
  }

  async function processQueue() {
    const st = store.getState();
    if (jobRunning || st.locked || st.paused || st.shadow) return;
    const [job, ...rest] = store.getJobs();
    if (!job) return;
    jobRunning = true;
    // Dequeue before running: a crash mid-job must never re-run a deploy on restart.
    store.setJobs(rest);
    const contact = contactOf(job.jid);
    const run = runLog.start({ kind: 'job', mode: 'real', contact, jid: job.jid });
    try {
      let out;
      let raw;
      try {
        raw = await stageLock(() => agent.runJob({ contact, implement: job.implement, onEvent: run.event }));
        out = core.parseJobOutput(raw);
      } catch (e) {
        run.fail(e);
        // Timeout, crash or unreadable output: the job may have deployed anything. Treat as incident.
        store.setState({ ...store.getState(), locked: true });
        alertIncident(job, contact, 'resultado desconocido');
        await say(`INCIDENT · job outcome unknown · ${contact?.name ?? job.jid}: ${job.implement.summary}\n${e.message}\nVerify prod manually, then send /desbloquear when done.`);
      }
      if (out) {
        run.finish({ result: raw, decision: out, outcome: out.result });
        await finishJob(job, contact, out);
      }
    } catch (e) {
      await say(`JOB ERROR · ${contact?.name ?? job.jid}: ${job.implement.summary}\n${e.message}`);
    } finally {
      jobRunning = false;
    }
    return processQueue();
  }

  async function finishJob(job, contact, { result, report, bubbles }) {
    const head = `JOB ${result} · ${contact.name}: ${job.implement.summary}`;
    const ok = result === 'deployed';
    remember(job.jid, ok ? `desplegado: ${job.implement.summary}` : `falló el job (${result}): ${job.implement.summary}`);
    if (result === 'rolled-back') {
      store.setState({ ...store.getState(), locked: true });
      alertIncident(job, contact, 'rolled-back');
      return say(`INCIDENT · ${head}\nBridge locked; send /desbloquear to resume.\n${report}`);
    }
    await say(`${head}\n${report}`);
    // The contact only ever hears about successes.
    if (ok) await deliver(job.jid, contact, bubbles);
  }

  // A feature-request handoff -> a petición (requests.js: an open one of the chat with the same ask absorbs it), its
  // PETICIÓN self-chat line and an archivist event. Shadow too, flagged.
  async function registerRequest(jid, contact, handoff) {
    if (handoff?.type !== 'feature-request') return;
    const shadow = shadowFor(jid);
    const r = requests.fromHandoff(jid, contact, handoff, { shadow });
    if (!r) return;
    await say(`${shadow ? '[sombra] ' : ''}PETICIÓN #${r.id} · ${via(jid)} · ${contact.name}: ${r.summary}`);
    remember(jid, `petición #${r.id} registrada: ${r.summary} (${r.status})`);
  }

  // The stored entry's identity lets a deferred release detect cancellation or replacement. -> deliver()'s status, or
  // false when there is nothing (left) to release.
  async function releaseHeld(jid, contact, held = store.getHeld(jid)) {
    if (!held || store.getHeld(jid) !== held || releasingHeld.has(held)) return false;
    releasingHeld.add(held);
    try {
      return await deliver(jid, contact, held.bubbles, [], held);
    } finally {
      releasingHeld.delete(held);
    }
  }

  // files: an execution's outbox files ({ path, name, mimetype }), sent after the bubbles (none if those were blocked).
  // -> 'sent' | 'deferred' (to the next opening) | 'withheld' (shadow, paused, owner active: a draft to the owner) |
  // 'blocked' (secret guard) | 'canceled' (the held ack was replaced meanwhile) | null (nothing to deliver).
  async function deliver(jid, contact, bubbles, files = [], held, covers, owned) {
    if (!bubbles?.length && !files.length) return null;
    const st = store.getState();
    // Held for the owner to send themselves; ownerActive = they are handling the chat right now.
    const shadow = shadowFor(jid);
    if (shadow || st.paused || ownerActive(jid)) {
      if (shadow && held) store.clearHeld(jid);
      await say([`[no enviado · ${via(jid)}] → ${contact.name}:`, ...bubbles, ...(files.length ? [`Archivos: ${files.map((f) => f.path).join(', ')}`] : [])].join('\n\n'));
      return 'withheld';
    }
    if (!inHours(jid)) {
      clock.setTimer(() => (held ? releaseHeld(jid, contact, held) : deliver(jid, contact, bubbles, files, undefined, covers, owned))
        .catch((e) => say(`ERROR deliver · ${contact.name}\n${e.message}`)), msUntilOpening());
      return 'deferred';
    }
    if (!(await sendBubbles(jid, bubbles, held, owned))) return held && store.getHeld(jid) !== held ? 'canceled' : 'blocked';
    for (const f of files) await sendFile(jid, contact, f);
    store.setAnswered(jid, covers); // once all of it went out (a work run's REPLY; nothing to mark otherwise)
    return 'sent';
  }

  return { handleMessage, processQueue, restorePending, sendManual, sendManualSticker, askContact, say, catchUpArchive, simActive: () => sim.active(),
    // Resolves once the execution in flight (if any) has finished; for tests and a clean shutdown.
    executionIdle: () => executing?.done ?? Promise.resolve() };
}
