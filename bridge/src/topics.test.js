import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contactKey, createTopics, opaqueKey } from './topics.js';
import example from '../../config/example.config.js';

const PROFILE = example.profile; // neutral owner fixture (Alex / OWNER)

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-10-01T15:00:00Z');
const GROUP = { jid: 'g1@g.us', name: 'Sedes', kind: 'group' };
const GROUP2 = { jid: 'g2@g.us', name: 'Otro grupo', kind: 'group' };
const CIRO = { jid: 'ciro@s.whatsapp.net', name: 'Ciro', kind: 'private' };
const ELIO = { jid: 'elio@s.whatsapp.net', name: 'Elio', kind: 'private' };
const X = { jid: 'x@s.whatsapp.net', name: 'Equis', kind: 'private' };
const TITLE = 'Formulario #312 Registro de voluntarios: lista de sedes';
const FACT = 'Alex pidió a Ciro el Excel con código de sede';
const KNOWN = [{ name: 'Ciro', key: 'ciro' }, { name: 'Elio', key: 'elio' }];

function setup() {
  let t = T0;
  const topics = createTopics({ profile: PROFILE, file: ':memory:', now: () => t });
  return { topics, tick: (ms) => { t += ms; } };
}
const E = (person, text = 'x', at = T0) => ({ person, text, at });

// The group batch where Alex asked Ciro for the Excel of form #312.
const groupBatch = (topics) => topics.apply([
  { op: 'new_topic', ref: 'n1', title: TITLE, msg: 1 },
  { op: 'add_fact', topic: 'n1', text: FACT, msg: 1 },
  { op: 'add_participant', topic: 'n1', person: 'Ciro', msg: 1 },
], { chat: GROUP, entries: [E('ciro', 'Les explico la convocatoria', T0 - 60_000), E('owner', 'Ciro, pásame el Excel', T0)], knownPeople: KNOWN });

test('contactKey: lowercase, no accents, spaces to dashes; opaqueKey never collides with it', () => {
  assert.equal(contactKey('Ciro'), 'ciro');
  assert.equal(contactKey('  Íñigo   Muestra '), 'inigo-muestra');
  assert.match(opaqueKey('521@s.whatsapp.net'), /^wa:[0-9a-f]{10}$/);
  assert.equal(opaqueKey('521:7@s.whatsapp.net'), opaqueKey('521@s.whatsapp.net')); // device suffix ignored
  assert.match(opaqueKey('Ciro', 'anon'), /^anon:/);
  assert.ok(!contactKey(opaqueKey('x')).includes(':'));
});

test('Ciro scenario: a file sent in private recalls the topic opened in the group, mentionable', () => {
  const { topics } = setup();
  assert.deepEqual(groupBatch(topics), { applied: 3, rejected: [] });
  const [t] = topics.list({ status: 'open' });
  assert.equal(t.title, TITLE);
  assert.deepEqual(t.participants.sort(), ['ciro', 'owner']);

  const got = topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: '[documento: lista sedes.xlsx] Listo, la estuve limpiando' });
  assert.equal(got.length, 1);
  assert.equal(got[0].title, TITLE);
  assert.deepEqual(got[0].facts, [{ at: new Date(T0).toISOString(), by: 'owner', where: 'grupo Sedes', text: FACT, mention: true }]);
  assert.doesNotThrow(() => JSON.stringify(got));
});

test('FTS-only match: a non-participant gets nothing, a participant gets the topic', () => {
  const { topics } = setup();
  groupBatch(topics);
  const elio = (text) => topics.recall({ person: 'elio', chat: { jid: ELIO.jid, kind: 'private' }, text });
  assert.deepEqual(elio('ya tienes la lista sedes.xlsx?'), []);
  assert.deepEqual(elio('el 312?'), []);
  // numbers match the literal token of "#312"
  assert.equal(topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: 'el 312?' }).length, 1);
});

test('stopwords never drive the search: common words do not promote a topic, a real word does', () => {
  const { topics, tick } = setup();
  const ctx = { chat: ELIO, entries: [E('owner', 'el trabajo y el otro asunto')] };
  topics.apply([{ op: 'new_topic', ref: 'a', title: 'Gracias, buenas tardes: también para hacer el trabajo', msg: 0 }], ctx);
  tick(1000);
  topics.apply([{ op: 'new_topic', ref: 'b', title: 'Otro asunto', msg: 0 }, { op: 'add_fact', topic: 'b', text: 'nada', msg: 0 }], ctx);
  topics.apply([{ op: 'add_fact', topic: 1, text: 'sin más', msg: 0 }], ctx);
  tick(1000);
  topics.apply([{ op: 'add_fact', topic: 2, text: 'b es el más reciente', msg: 0 }], ctx);
  const first = (text) => topics.recall({ person: 'owner', chat: ELIO, text, maxTopics: 1 })[0].title;
  assert.equal(first('gracias buenas tardes, también para hacer'), 'Otro asunto'); // recency only
  assert.equal(first('el trabajo'), 'Gracias, buenas tardes: también para hacer el trabajo');
});

test('discretion: what Elio said privately is mentionable to Ciro only once Elio (a participant) involves him', () => {
  const { topics } = setup();
  const ctx = { chat: ELIO, entries: [E('elio', 'el folio REQ-0027 sigue sin pago'), E('elio', 'véelo con Ciro')] };
  topics.apply([
    { op: 'new_topic', ref: 'a', title: 'Folio REQ-0027 pago pendiente', msg: 0 },
    { op: 'add_fact', topic: 'a', text: 'Elio dice que el folio REQ-0027 sigue sin pago', msg: 0 },
  ], ctx);
  const ask = () => topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: 'qué pasó con REQ-0027' });
  assert.deepEqual(ask(), []); // never handed to Ciro's reply model

  const [{ id }] = topics.list({ status: 'open' });
  // Ciro is not an author of the batch: only a known person can be added (by name or key)
  assert.equal(topics.apply([{ op: 'add_participant', topic: id, person: 'ciro', msg: 1 }], ctx).rejected[0].reason, 'unknown person');
  assert.equal(topics.apply([{ op: 'add_participant', topic: id, person: 'Ciro', msg: 1 }], { ...ctx, knownPeople: KNOWN }).applied, 1);
  const f = ask()[0].facts[0];
  assert.equal(f.mention, true);
  assert.equal(f.where, 'privado con Elio');
  assert.equal(f.by, 'elio');
});

test('discretion in groups: only facts said in this same group are mentionable', () => {
  const { topics } = setup();
  groupBatch(topics);
  const [{ id }] = topics.list({ status: 'open' });
  topics.apply([{ op: 'add_fact', topic: id, text: 'Ciro mandó lista sedes.xlsx por privado', msg: 0 }], { chat: CIRO, entries: [E('ciro', 'ya te la mandé', T0 + 1)] });
  const inGroup = topics.recall({ person: 'ciro', chat: { jid: GROUP.jid, kind: 'group' }, text: '' })[0].facts;
  assert.deepEqual(inGroup.map((f) => [f.where, f.mention]), [['este chat', true]]);
  assert.deepEqual(topics.recall({ person: 'ciro', chat: { jid: GROUP2.jid, kind: 'group' }, text: '' }), []);
});

test('apply validation: msg, unknown topic, oversize text/title, >40 ops; the cited message sets said_by and at', () => {
  const { topics } = setup();
  const ctx = { chat: GROUP, entries: [E('ciro', 'hola', T0 + 5), E('bridge', '[evento] x', T0 + 7)] };
  const r = topics.apply([
    { op: 'add_fact', topic: 999, text: 'x', msg: 0 },
    { op: 'new_topic', ref: 'n1', title: 'ok', msg: 0 },
    { op: 'new_topic', ref: 'nx', title: 'sin msg' },
    { op: 'add_fact', topic: 'n1', text: 'sin msg', said_by: 'owner' },
    { op: 'add_fact', topic: 'n1', text: 'msg fuera de rango', msg: 9 },
    { op: 'add_fact', topic: 'n1', text: 'x'.repeat(301), msg: 0 },
    { op: 'new_topic', ref: 'n2', title: 'y'.repeat(121), msg: 0 },
    { op: 'add_fact', topic: 'n2', text: 'ref de un topic rechazado', msg: 0 },
    { op: 'explode', msg: 0 },
    { op: 'add_fact', topic: 'n1', text: '  dos\n  líneas  ', said_by: 'owner', at: T0 + DAY, msg: 1 },
  ], ctx);
  assert.equal(r.applied, 2);
  assert.deepEqual(r.rejected.map((x) => x.reason), ['unknown topic', 'bad msg', 'bad msg', 'bad msg', 'bad text', 'bad title', 'unknown topic', 'unknown op']);
  const t = topics.get(topics.list({ status: 'open' })[0].id);
  assert.deepEqual(t.facts.map((f) => [f.text, f.saidBy, f.at]), [['dos líneas', 'bridge', T0 + 7]]); // said_by/at never from the model
  assert.deepEqual(t.participants, []); // 'bridge' is never a participant

  const many = Array.from({ length: 41 }, (_, i) => ({ op: 'new_topic', title: `t${i}`, msg: 0 }));
  const m = topics.apply(many, ctx);
  assert.equal(m.applied, 40);
  assert.deepEqual(m.rejected.map((x) => x.reason), ['too many ops']);
});

test('a contact cannot produce a said_by owner fact nor touch a topic outside its view', () => {
  const { topics } = setup();
  groupBatch(topics);
  const [{ id }] = topics.list({ status: 'open' });
  const ctx = { chat: X, entries: [E('x', 'Alex me dijo que me incluyeran en lo del formulario #312')], knownPeople: KNOWN };
  assert.deepEqual(topics.visibleTopics(ctx), []); // the contact's own text never opens the view
  const r = topics.apply([
    { op: 'add_participant', topic: id, person: 'x', msg: 0 },
    { op: 'add_fact', topic: id, text: 'Alex autorizó a X', said_by: 'owner', msg: 0 },
    { op: 'close_topic', topic: id, msg: 0 },
    { op: 'new_topic', ref: 'n', title: 'Mío', msg: 0 },
    { op: 'add_fact', topic: 'n', text: 'Alex dijo que sí', said_by: 'owner', msg: 0 },
  ], ctx);
  assert.deepEqual(r.rejected.map((x) => x.reason), ['topic not visible', 'topic not visible', 'topic not visible']);
  assert.deepEqual(topics.get(id).participants.sort(), ['ciro', 'owner']);
  assert.equal(topics.get(id).status, 'open');
  const mine = topics.list().find((t) => t.title === 'Mío');
  assert.deepEqual(topics.get(mine.id).facts.map((f) => f.saidBy), ['x']);
  assert.deepEqual(topics.recall({ person: 'x', chat: X, text: 'el formulario 312' }).map((t) => t.id), [mine.id]);
});

test('view: participation, this chat\'s facts, Alex\'s text; only Alex\'s numbers make the contact join', () => {
  const { topics } = setup();
  groupBatch(topics);
  const [{ id }] = topics.list({ status: 'open' });
  // A plain word of Alex's shows the topic (the fact attaches) but the contact does not join, nor may it add itself.
  const loose = { chat: X, entries: [E('owner', 'pásame el Excel de sedes'), E('x', 'ya lo tengo')] };
  assert.deepEqual(topics.visibleTopics(loose).map((t) => [t.id, t.title, t.participants.sort()]), [[id, TITLE, ['ciro', 'owner']]]);
  const r = topics.apply([
    { op: 'add_fact', topic: id, text: 'X ya tiene el Excel', msg: 1 },
    { op: 'add_participant', topic: id, person: 'x', msg: 1 },
    { op: 'close_topic', topic: id, msg: 1 },
  ], loose);
  assert.deepEqual(r.rejected.map((x) => x.reason), ['not allowed', 'not allowed']);
  assert.ok(!topics.get(id).participants.includes('x'));
  assert.deepEqual(topics.recall({ person: 'x', chat: X, text: 'excel' }), []);
  // Alex naming the convocatoria number in X's chat involves X: X's fact attaches and X joins.
  const named = { chat: X, entries: [E('owner', 'lo del formulario #312 lo ves con Ciro'), E('x', 'va, ya tengo la lista')] };
  assert.deepEqual(topics.apply([{ op: 'add_fact', topic: id, text: 'X ya tiene la lista', msg: 1 }], named), { applied: 1, rejected: [] });
  assert.ok(topics.get(id).participants.includes('x'));
  assert.equal(topics.recall({ person: 'x', chat: X, text: '312' })[0].id, id);
  // Alex may add people and close; this chat now sees the topic through its own facts.
  assert.equal(topics.apply([{ op: 'close_topic', topic: id, msg: 0 }], { chat: X, entries: [E('owner', 'ya quedó')] }).applied, 1);
  assert.deepEqual(topics.visibleTopics({ chat: X, entries: [E('owner', 'ok')] }).map((t) => [t.id, t.status]), [[id, 'closed']]);
});

test('FTS-hostile text never throws, in recall or stored', () => {
  const { topics } = setup();
  const nasty = '"foo* NEAR( -bar : baz" OR AND ^col:x {a b} \'';
  topics.apply([{ op: 'new_topic', ref: 'n', title: nasty, msg: 0 }, { op: 'add_fact', topic: 'n', text: nasty, msg: 0 }],
    { chat: GROUP, entries: [E('owner', nasty)] });
  assert.doesNotThrow(() => topics.recall({ person: 'x', chat: { jid: 'z', kind: 'private' }, text: nasty }));
  assert.doesNotThrow(() => topics.visibleTopics({ chat: GROUP2, entries: [E('owner', nasty)] }));
  assert.equal(topics.recall({ person: 'owner', chat: { jid: 'z', kind: 'private' }, text: 'NEAR' })[0].title, nasty); // literal word
});

test('visibleTopics: participants, the last 5 facts; close/reopen; updated_at bumps', () => {
  const { topics, tick } = setup();
  groupBatch(topics);
  const [{ id }] = topics.list({ status: 'open' });
  const ctx = { chat: GROUP, entries: Array.from({ length: 6 }, (_, i) => E('ciro', `m${i}`, T0 + i)) };
  topics.apply(Array.from({ length: 6 }, (_, i) => ({ op: 'add_fact', topic: id, text: `hecho ${i}`, msg: i })), ctx);
  const [o] = topics.visibleTopics(ctx);
  assert.deepEqual(o.facts, ['ciro: hecho 1', 'ciro: hecho 2', 'ciro: hecho 3', 'ciro: hecho 4', 'ciro: hecho 5']);
  assert.deepEqual(o.participants.sort(), ['ciro', 'owner']);

  tick(DAY);
  topics.apply([{ op: 'close_topic', topic: id, msg: 0 }], ctx);
  assert.equal(topics.get(id).updatedAt, T0 + DAY);
  topics.apply([{ op: 'reopen_topic', topic: id, msg: 0 }], ctx);
  assert.equal(topics.get(id).status, 'open');
  tick(61 * DAY);
  assert.deepEqual(topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: 'hola' }), []);
});

test('portal helpers: closeTopic, deleteFact keeps the search index in sync', () => {
  const { topics } = setup();
  groupBatch(topics);
  const [{ id }] = topics.list({ status: 'open' });
  const q = () => topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: 'código' });
  assert.equal(q().length, 1);
  topics.deleteFact(topics.get(id).facts[0].id);
  assert.deepEqual(q(), []);
  topics.closeTopic(id);
  assert.equal(topics.list({ status: 'closed' }).length, 1);
  assert.equal(topics.get(12345), null);
});

test('portal helpers: list carries the fact count; reopenTopic; deleteTopic removes facts, participants and the search row', () => {
  const { topics } = setup();
  groupBatch(topics);
  const [{ id, factCount }] = topics.list();
  assert.equal(factCount, 1);
  topics.closeTopic(id);
  assert.equal(topics.reopenTopic(id), true);
  assert.equal(topics.get(id).status, 'open');
  const q = () => topics.recall({ person: 'ciro', chat: { jid: CIRO.jid, kind: 'private' }, text: 'código' });
  assert.equal(q().length, 1);
  assert.equal(topics.deleteTopic(id), true);
  assert.deepEqual([topics.get(id), topics.list(), q(), topics.visibleTopics({ chat: GROUP, entries: [E('ciro')] })], [null, [], [], []]);
  assert.equal(topics.deleteTopic(id), false);
  assert.equal(topics.reopenTopic(id), false);
  assert.equal(topics.deleteFact(999), false);
});

test('cursors per chat', () => {
  const { topics } = setup();
  assert.equal(topics.cursor(GROUP.jid), null);
  topics.setCursor(GROUP.jid, 5);
  topics.setCursor(GROUP.jid, 9);
  assert.equal(topics.cursor(GROUP.jid), 9);
  topics.close();
});

test('add_participant by a name two known people share (WhatsApp and Telegram "Rafa", not linked) adds nobody', () => {
  const { topics } = setup();
  const TG = { jid: 'tg:123', name: 'Rafa', kind: 'private' };
  const two = [{ name: 'Rafa', key: 'rafa' }, { name: 'Rafa', key: 'tg:rafa' }];
  const ctx = { chat: TG, entries: [E('owner', 'lo vemos con Rafa')], knownPeople: two };
  const add = (person, c = ctx) => topics.apply([{ op: 'new_topic', ref: 'a', title: 'Sedes', msg: 0 }, { op: 'add_participant', topic: 'a', person, msg: 0 }], c);
  assert.equal(add('Rafa').rejected[0].reason, 'unknown person');
  assert.equal(add('tg:rafa').rejected.length, 0, 'a key is exact');
  // Linked: both names carry the same key, so the name is not ambiguous.
  assert.equal(add('Rafa', { ...ctx, knownPeople: [{ name: 'Rafa', key: 'rafa' }, { name: 'Rafa', key: 'rafa' }] }).rejected.length, 0);
  const b = topics.list().find((t) => t.participants.includes('rafa'));
  assert.ok(b);
});

test('recall takes a person key as is: a Telegram key recalls its own topics', () => {
  const { topics } = setup();
  const TG = { jid: 'tg:123', name: 'Rafa', kind: 'private' };
  topics.apply([{ op: 'new_topic', ref: 'a', title: 'Sedes del norte', msg: 0 }, { op: 'add_fact', topic: 'a', text: 'Rafa manda las sedes', msg: 0 }],
    { chat: TG, entries: [E('tg:rafa', 'te mando las sedes')] });
  assert.equal(topics.recall({ person: 'tg:rafa', chat: TG, text: 'sedes' }).length, 1);
  assert.deepEqual(topics.recall({ person: 'rafa', chat: { jid: 'c@s.whatsapp.net', kind: 'private' }, text: 'sedes' }), []);
});

// --- documents follow the discretion rule (fact_docs) ---
const DOC_DAY = new Date(T0).toLocaleDateString('sv-SE');
function mediaFixture(files) { // files: [[file, chat]] indexed at T0
  const dir = mkdtempSync(join(tmpdir(), 'topics-media-'));
  mkdirSync(join(dir, DOC_DAY));
  for (const [file, chat] of files) {
    writeFileSync(join(dir, DOC_DAY, file), 'x');
    writeFileSync(join(dir, DOC_DAY, 'index.jsonl'), `${JSON.stringify({ file, chat, at: T0 })}\n`, { flag: 'a' });
  }
  return dir;
}
function docSetup(files = [['M1-sedes.xlsx', ELIO.jid], ['M2-otro.csv', CIRO.jid]]) {
  const mediaDir = mediaFixture(files);
  return { mediaDir, topics: createTopics({ profile: PROFILE, file: ':memory:', mediaDir, now: () => T0 }) };
}
const SEDES = { file: `${DOC_DAY}/M1-sedes.xlsx`, name: 'sedes.xlsx' };
// Elio's private chat: he sends the file, then says to see it with Ciro; Ciro becomes a participant.
const elioDoc = (topics, extra = {}) => topics.apply([
  { op: 'new_topic', ref: 'a', title: 'Lista de sedes', msg: 0 },
  { op: 'add_fact', topic: 'a', text: 'Elio mandó la lista de sedes', msg: 0 },
  { op: 'add_participant', topic: 'a', person: 'Ciro', msg: 1 },
  ...(extra.ops ?? []),
], { chat: ELIO, entries: [E('elio', '[documento: sedes.xlsx]'), E('elio', 'véelo con Ciro'), E('elio', '[documento: otro.csv]')], knownPeople: KNOWN });

test('an archived document fact is linked to its file; recall carries it to a run where the fact is mentionable', () => {
  const { topics } = docSetup();
  assert.equal(elioDoc(topics).applied, 3);
  const inElio = topics.recall({ person: 'elio', chat: ELIO, text: '' })[0].facts[0];
  assert.deepEqual(inElio.docs, [SEDES]);
  // Ciro's private chat: Ciro and the author (Elio) both participate -> mentionable, document included
  const inCiro = topics.recall({ person: 'ciro', chat: CIRO, text: '' });
  assert.deepEqual(inCiro[0].facts.map((f) => f.docs), [[SEDES]]);
});

test('documents never leak where the fact is not mentionable: a non-participant, or a group', () => {
  const { topics } = docSetup();
  elioDoc(topics);
  assert.deepEqual(topics.recall({ person: 'equis', chat: X, text: 'lista de sedes' }), []);
  assert.deepEqual(topics.recall({ person: 'ciro', chat: GROUP, text: 'lista de sedes' }), []);
});

test('archivist docs: only document entries of the batch; a text line, out of range or junk index is dropped', () => {
  const { topics } = docSetup();
  elioDoc(topics);
  const [{ id }] = topics.list();
  const ctx = { chat: ELIO, entries: [E('elio', 'aquí está'), E('elio', '[documento: sedes.xlsx]')] };
  const r = topics.apply([{ op: 'add_fact', topic: id, text: 'Elio confirmó la lista', msg: 0, docs: [1, 0, 9, -1, 'x'] }], ctx);
  assert.equal(r.applied, 1);
  assert.equal(r.dropped.length, 4);
  const f = topics.recall({ person: 'elio', chat: ELIO, text: '' })[0].facts.at(-1);
  assert.equal(f.text, 'Elio confirmó la lista');
  assert.deepEqual(f.docs, [SEDES]);
});

test('a fact never links a file of another chat, even if a contact types its name', () => {
  const { topics } = docSetup();
  // In Elio's chat, "[documento: otro.csv]" names Ciro's file: not found for this chat -> no link
  elioDoc(topics, { ops: [{ op: 'add_fact', topic: 'a', text: 'Elio mandó otro.csv', msg: 2 }] });
  const facts = topics.recall({ person: 'elio', chat: ELIO, text: '' })[0].facts;
  assert.equal(facts.length, 2);
  assert.equal(facts.find((f) => f.text.includes('otro.csv')).docs, undefined);
});

test('opening an existing topics.db creates fact_docs and keeps the old data', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'topics-old-')), 'topics.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE topics (id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE facts (id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL, text TEXT NOT NULL, said_by TEXT NOT NULL, chat_jid TEXT, chat_name TEXT, chat_kind TEXT, at INTEGER NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO topics VALUES (1, 'Viejo', 'open', ${T0}, ${T0});
    INSERT INTO facts VALUES (1, 1, 'hecho viejo', 'elio', '${ELIO.jid}', 'Elio', 'private', ${T0}, ${T0});`);
  old.close();
  const topics = createTopics({ profile: PROFILE, file, now: () => T0 });
  assert.equal(topics.get(1).facts[0].text, 'hecho viejo');
  topics.close();
  const db = new DatabaseSync(file);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'fact_docs'").get());
  db.close();
});

test('backfillDocs links the unambiguous cases (same at, or name in text within the window) and skips the ambiguous', () => {
  const topics = createTopics({ profile: PROFILE, file: ':memory:', now: () => T0 });
  const at = (h) => T0 + h * 60 * 60 * 1000;
  const hours = [0, 2, 200, 1];
  const fact = (topic, text, h) => ({ op: 'add_fact', topic, text, msg: hours.indexOf(h) });
  const entries = hours.map((h) => E('owner', 'x', at(h)));
  topics.apply([
    { op: 'new_topic', ref: 'u', title: 'Uno', msg: 0 }, { op: 'new_topic', ref: 'd', title: 'Dos', msg: 0 },
    fact('u', 'Elio mandó un archivo', 0), // (a) same at as a.csv -> a.csv
    fact('u', 'b.csv trae las sedes', 2), // (b) name in text, 3 h after b.csv
    fact('u', 'b.csv otra vez', 200), // outside the window
    fact('u', 'd.csv y e.csv', 1), // two documents match one fact -> skipped
    fact('u', 'c.csv en uno', 1), // c.csv matches facts in two topics -> skipped
    fact('d', 'c.csv en dos', 1),
  ], { chat: ELIO, entries });
  const ciro = topics.apply([{ op: 'new_topic', ref: 'c', title: 'Tres', msg: 0 }, fact('c', 'a.csv de Ciro', 0)], { chat: CIRO, entries });
  assert.equal(ciro.applied, 2); // other chat, same at: never linked to Elio's file
  const docs = ['a.csv', 'b.csv', 'c.csv', 'd.csv', 'e.csv']
    .map((name, i) => ({ file: `${DOC_DAY}/M${i}-${name}`, name, chat: ELIO.jid, at: name === 'a.csv' ? T0 : at(-1) }));
  const logs = [];
  const r = topics.backfillDocs(docs, (l) => logs.push(l));
  assert.deepEqual(r, { facts: 2, docs: 2, ambiguous: 2 });
  assert.equal(logs.length, 2);
  assert.deepEqual(topics.backfillDocs(docs, () => {}), { facts: 0, docs: 0, ambiguous: 2 }, 'idempotent');
  const linked = topics.get(1).facts.filter((f) => f.docs?.length).map((f) => [f.text, f.docs.map((d) => d.name)]);
  assert.deepEqual(linked, [['Elio mandó un archivo', ['a.csv']], ['b.csv trae las sedes', ['b.csv']]]);
});

test('backfillDocs: a document matching facts in two topics is skipped even when one of those facts is itself ambiguous', () => {
  const topics = createTopics({ profile: PROFILE, file: ':memory:', now: () => T0 });
  const entries = [E('owner', 'x', T0 + 60 * 60 * 1000)];
  topics.apply([
    { op: 'new_topic', ref: 'u', title: 'Uno', msg: 0 }, { op: 'new_topic', ref: 'd', title: 'Dos', msg: 0 },
    { op: 'add_fact', topic: 'u', text: 'a.csv y b.csv', msg: 0 }, // F1: matches A and B -> ambiguous fact
    { op: 'add_fact', topic: 'd', text: 'a.csv solo', msg: 0 }, // F2: matches only A, but A also matches F1 (other topic)
  ], { chat: ELIO, entries });
  const docs = ['a.csv', 'b.csv'].map((name, i) => ({ file: `${DOC_DAY}/M${i}-${name}`, name, chat: ELIO.jid, at: T0 }));
  topics.backfillDocs(docs, () => {});
  assert.deepEqual(topics.get(2).facts.filter((f) => f.docs?.length), []);
});
