import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHistory } from './portal-view.js';

const MAX_TRANSCRIPT = 30;
const MAX_SENT_IDS = 1000;
const MAX_HANDOFFS = 20;

// Full per-chat history (transcript entries + {kind:'handoff'} lines), append-only; read only to feed the archivist.
export const historyFile = (dir, jid) => join(dir, 'history', `${encodeURIComponent(jid)}.jsonl`);
export const historyJid = (file) => decodeURIComponent(file.replace(/\.jsonl$/, ''));

// ponytail: whole state in one JSON file rewritten on each change; fine for a handful of chats.
export function createStore(dir, { initialState }) {
  mkdirSync(join(dir, 'history'), { recursive: true });
  const file = join(dir, 'store.json');
  const data = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { transcripts: {}, lastManual: {}, sentIds: [], state: initialState(), jobs: [] };
  data.pending ??= {}; // jid -> due time (ms) of a scheduled reply
  data.handoffs ??= {};
  data.proposals ??= []; // work-run proposals (investigations.js), never pruned: one per action an autonomous contact needs
  data.held ??= {}; // jid -> { bubbles, at }: a reply run's ack held while a work run answers (bridge.js act, delegated)
  data.seq ??= 0; // the bridge's arrival order, stamped on each transcript entry: WhatsApp times can arrive out of order
  data.answeredSeq ??= {}; // jid -> seq: the newest contact message a delivered answer covered (bridge.js reply guard)
  const sent = new Set(data.sentIds);

  function save() {
    data.sentIds = [...sent].slice(-MAX_SENT_IDS);
    writeFileSync(`${file}.tmp`, JSON.stringify(data));
    renameSync(`${file}.tmp`, file);
  }

  function updateProposal(id, patch) {
    const p = data.proposals.find((x) => x.id === id);
    if (!p) return null;
    Object.assign(p, patch);
    save();
    return p;
  }

  const record = (jid, entry) => appendFileSync(historyFile(dir, jid), `${JSON.stringify(entry)}\n`);

  return {
    getTranscript: (jid) => data.transcripts[jid] ?? [],
    appendTranscript(jid, entry) {
      data.transcripts[jid] = [...(data.transcripts[jid] ?? []), { ...entry, seq: ++data.seq }].slice(-MAX_TRANSCRIPT);
      save();
      record(jid, entry);
    },
    getHistory: (jid) => (existsSync(historyFile(dir, jid)) ? parseHistory(readFileSync(historyFile(dir, jid), 'utf8')) : []),
    getHandoffs: (jid) => data.handoffs[jid] ?? [],
    addHandoff(jid, handoff) {
      data.handoffs[jid] = [...(data.handoffs[jid] ?? []), handoff].slice(-MAX_HANDOFFS);
      save();
      record(jid, { kind: 'handoff', ...handoff });
    },
    getLastManualFromMeAt: (jid) => data.lastManual[jid] ?? null,
    setLastManualFromMeAt(jid, ms) { data.lastManual[jid] = ms; save(); },
    isSentId: (id) => sent.has(id),
    addSentId(id) { sent.add(id); save(); },
    getState: () => data.state,
    setState(state) { data.state = state; save(); },
    getJobs: () => data.jobs,
    setJobs(jobs) { data.jobs = jobs; save(); },
    getPending: () => data.pending,
    setPending(jid, dueMs) { data.pending[jid] = dueMs; save(); },
    clearPending(jid) { delete data.pending[jid]; save(); },
    getHeld: (jid) => data.held[jid],
    getAllHeld: () => data.held,
    setHeld(jid, bubbles, at = Date.now()) { data.held[jid] = { bubbles, at }; save(); },
    // held: clear only that entry; one set since then belongs to a newer batch.
    clearHeld(jid, held) { if (data.held[jid] && (!held || data.held[jid] === held)) { delete data.held[jid]; save(); } },
    getAnswered: (jid) => data.answeredSeq[jid] ?? 0,
    // Only forward; an unknown (Infinity: an entry from before the seq) marks nothing.
    setAnswered(jid, seq) { if (Number.isFinite(seq) && seq > (data.answeredSeq[jid] ?? 0)) { data.answeredSeq[jid] = seq; save(); } },
    getProposals: () => data.proposals,
    // -> the stored proposal, with id = the next number (1, 2, ...).
    addProposal(p) {
      const stored = { id: (data.proposals.at(-1)?.id ?? 0) + 1, ...p };
      data.proposals.push(stored);
      try { save(); } catch (e) { data.proposals.pop(); throw e; } // never in memory without being on disk
      return stored;
    },
    // patch: status and, once executed (bridge.js), report, files, finishedAt. -> the updated proposal, or null for an unknown id.
    updateProposal,
    setProposalStatus: (id, status) => updateProposal(id, { status }),
  };
}
