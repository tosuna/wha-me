import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

// Investigations: a reply run of a contacts.json `investigate` contact that ends with a bug/outage handoff launches, in the
// background, a longer run that can read production infrastructure (agent.js runInvestigation, infra-mcp.js). Its reply is
// a draft posted to the self-chat; only `/investigar si <n>` sends it to the contact.
// Work runs: for an `autonomous` contact, these handoff types launch instead the same read-only run (agent.js runWork, infra
// only when the tenant has it) whose output goes to onWork: its REPLY is delivered, its PROPOSE blocks become proposals.
// Both kinds share the one-per-chat rule, the AWS wait and `/investigar <n>` retries.
const TRIGGERS = new Set(['bug', 'outage']);
const WORK_TRIGGERS = new Set(['action', 'follow-up', 'unknown', 'bug', 'outage']);
const STATE_LABEL = { running: 'corriendo', 'pending-credential': 'esperando AWS', failed: 'falló', draft: 'borrador listo' };
const USAGE = 'uso: /investigar (lista), /investigar <n> (reintenta), /investigar si <n> (envía el borrador), /investigar no <n> (lo descarta)';
const firstLine = (e) => String(e?.stderr || e?.message || e).trim().split('\n')[0];

// AWS credential check before each run: the infra MCP uses the same CLI session.
export const awsPreflight = () => promisify(nodeExecFile)('aws', ['sts', 'get-caller-identity'], { timeout: 20_000 });

// parse: core.parseAgentOutput with the bridge's options; send(jid, bubbles) -> false if blocked (bridge sendBubbles);
// paused: () => the owner's /pausa; hasInfra(contact): its tenant has knowledge.tenants.<t>.infra.
// transcriptOf(jid): the chat as it is now, read at each launch: it then holds the bubbles the reply run just sent.
// parse(text, { propose }): propose for work runs. onWork({ n, jid, contact }, out, run): a finished work run's output (bridge.js).
// onWorkFailed({ n, jid, contact }): a work run that failed or waits for AWS: it will not answer the contact (bridge.js).
// askedOf(jid) / askedSeq(jid): the chat's count of messages that schedule a reply, and the newest one's arrival seq (bridge.js).
// openRequestsOf(jid): the chat's open Peticiones, read at each launch like the transcript (a handoff's same_as).
export function createInvestigations({ agent, parse, say, notify, trace, runLog, send, paused, hasInfra, transcriptOf, openRequestsOf, preflight = awsPreflight, log, onWork, onWorkFailed, askedOf, askedSeq }) {
  // ponytail: in memory, numbered per process; a restart loses open drafts (the owner answers by hand). Persist if that matters.
  const open = new Map(); // n -> { n, jid, contact, handoff, health, topics, work, state, bubbles, relaunched, previous, covers }
  let next = 0;
  const noun = (i) => (i.work ? 'trabajo' : 'investigación');

  // A work run that will not answer: the held ack goes out.
  async function releaseFallback(i) {
    if (!i.work) return;
    try {
      await onWorkFailed(i);
    } catch (e) {
      log(`trabajo ${i.n} (${i.contact.name}): no se pudo enviar el acuse pendiente: ${firstLine(e)}`);
    }
  }

  async function waitForAws(i, line) {
    i.state = 'pending-credential';
    await releaseFallback(i);
    notify({ title: 'wha-me', message: `AWS vencido: ${noun(i)} en espera`, key: 'investigation-aws' });
    await say(`${noun(i).toUpperCase()} en espera · ${i.contact.name}: la sesión de AWS se venció o no responde (${line}). Corre \`aws login\` en la Mac y manda /investigar ${i.n} para reintentar.`);
  }

  async function launch(i) {
    i.state = 'running';
    i.noInfra = false;
    const { n, jid, contact } = i;
    // A work run of a tenant without infra reads no AWS, so it needs no session. With an expired session a work run goes on
    // without the infra MCP (it still answers from code and DB); an investigation needs infra, so it waits.
    if (!i.work || hasInfra(i.contact)) {
      try {
        await preflight();
      } catch (e) {
        if (!i.work) return waitForAws(i, firstLine(e));
        i.noInfra = true;
        notify({ title: 'wha-me', message: 'AWS vencido: trabajo sin infraestructura', key: 'work-aws' });
        await say(`TRABAJO ${n} · ${contact.name}: la sesión de AWS se venció (${firstLine(e)}); sigue sin las herramientas de infraestructura. Corre \`aws login\` en la Mac para recuperarlas.`);
      }
    }
    const [verb, mode] = i.work ? ['TRABAJANDO', 'trabajo'] : ['INVESTIGANDO', 'investiga'];
    await say(`${verb} ${n} · ${contact.name} (${String(i.handoff.fields?.summary || i.handoff.type).slice(0, 120)}). Lo ves en vivo con: tail -f ~/Library/Logs/wha-me.log | grep "${mode} ${contact.name}"`);
    const t = trace.turn({ mode, contact, jid });
    const run = runLog.start({ kind: i.work ? 'work' : 'investigation', mode: 'real', contact, jid });
    let r;
    let out;
    const mark = askedOf(jid); // read with the transcript: a later message is one this run never saw
    i.covers = askedSeq(jid); // the newest message it reads: what its REPLY answers (bridge.js answered mark)
    try {
      const onEvent = (e) => { t.event(e); run.event(e); };
      r = await agent[i.work ? 'runWork' : 'runInvestigation']({ contact, transcript: transcriptOf(jid), openRequests: openRequestsOf(jid), health: i.health, topics: i.topics, handoff: i.handoff, onEvent, ...(i.noInfra && { infra: false }), ...(i.previous && { previous: i.previous }) });
      out = parse(r.result, { propose: !!i.work });
    } catch (e) {
      t.decision({ error: e });
      run.fail(e);
      i.state = 'failed';
      await releaseFallback(i);
      return say(`${noun(i).toUpperCase()} ${n} falló · ${contact.name}: ${e.message}. Manda /investigar ${n} para reintentar.`);
    }
    t.decision(out);
    const evidence = out.handoff?.fields?.evidence ?? '';
    const expired = evidence.match(/CREDENCIAL_VENCIDA:[^\n]*/);
    if (i.work && !expired) {
      // The contact wrote while it ran: its REPLY ignores them. Once, it runs again on the whole chat with this output as a
      // head start; a second time it goes out anyway.
      if (askedOf(jid) !== mark) {
        if (!i.relaunched) {
          run.finish({ result: r.result, decision: out, outcome: 'stale' });
          // covers Infinity until the relaunch reads the chat: a message landing meanwhile is one it will read (planWork).
          Object.assign(i, { relaunched: true, covers: Infinity, previous: { reply: out.bubbles.join('\n'), evidence } });
          await say(`TRABAJO ${n} · ${contact.name}: llegaron mensajes nuevos mientras corría; lo relanzo con toda la conversación`);
          return launch(i);
        }
        await say(`TRABAJO ${n} · ${contact.name}: llegaron mensajes nuevos también durante el relanzamiento; mando su respuesta de todos modos`);
      }
      open.delete(n);
      return onWork(i, out, run).finally(() => run.finish({ result: r.result, decision: out, outcome: 'work' }));
    }
    run.finish({ result: r.result, decision: out, outcome: expired ? 'credential' : out.bubbles.length ? 'draft' : 'no_draft' });
    if (expired) return waitForAws(i, expired[0]);
    if (!out.bubbles.length) {
      open.delete(n);
      return say(`INVESTIGACIÓN ${n} · ${contact.name}: sin borrador.\nEvidencia: ${evidence || '(ninguna)'}`);
    }
    Object.assign(i, { state: 'draft', bubbles: out.bubbles });
    return say([`BORRADOR ${n} · ${contact.name}`, ...out.bubbles, `Evidencia: ${evidence || '(ninguna)'}`,
      `Manda /investigar si ${n} para enviarlo o /investigar no ${n} para descartarlo.`].join('\n\n'));
  }

  const start = (i) => void launch(i).catch((e) => log(`investigación ${i.n} (${i.contact.name}): ${e.message}`));
  const isWork = (contact, handoff) => !!contact.autonomous && WORK_TRIGGERS.has(handoff?.type);
  const runningIn = (jid) => [...open.values()].find((i) => i.jid === jid && i.state === 'running');

  return {
    // Before acting on a reply run, decided once: delegated = maybeStart will launch a work run, whose REPLY answers the
    // contact; busy = the run active for a work-trigger handoff, which keeps this batch off a work run even if it ends first.
    // Delegated while busy only if that run answers these messages (covers: the newest one): it read them, or it can still
    // relaunch with them. A relaunch never relaunches again, so messages it did not read get the reply run's own answer.
    planWork({ jid, contact, handoff, covers }) {
      const busy = (isWork(contact, handoff) && runningIn(jid)) || null;
      return { delegated: isWork(contact, handoff) && (!busy || !busy.relaunched || covers <= busy.covers), busy };
    },
    // A run still working in the chat: it will answer (or release the held ack if it cannot).
    isRunning: (jid) => !!runningIn(jid),
    // After a reply run (bridge.js reply), shadow or live. Never awaits the investigation. -> true when one started.
    // busy: planWork's, so the decision made before the reply run acted stands.
    maybeStart({ jid, contact, handoff, health, topics, busy }) {
      const work = isWork(contact, handoff);
      if (!work && (!contact.investigate || !TRIGGERS.has(handoff?.type) || !hasInfra(contact))) return false;
      const running = busy ?? runningIn(jid);
      if (running) {
        log(`[${contact.name}] ${noun(running)} ${running.n} en curso: se ignora el nuevo ${handoff.type}`);
        return false;
      }
      const i = { n: ++next, jid, contact, handoff, health, topics, work };
      open.set(i.n, i);
      start(i);
      return true;
    },
    // /investigar <arg> -> reply text, or null when launch() posts its own messages.
    async handle(arg) {
      if (arg === '') {
        if (!open.size) return 'no hay investigaciones abiertas';
        return ['investigaciones abiertas:', ...[...open.values()].map((i) => `${i.n} · ${i.contact.name}${i.work ? ' · trabajo' : ''} · ${STATE_LABEL[i.state]}`)].join('\n');
      }
      const m = arg.match(/^(?:(si|sí|no)\s+)?(\d+)$/);
      if (!m) return USAGE;
      const [, verb, num] = m;
      const i = open.get(Number(num));
      if (!i) return `no hay investigación ${num}; manda /investigar para ver las abiertas`;
      const is = `la investigación ${i.n} está ${STATE_LABEL[i.state]}`;
      if (verb === 'no') {
        if (i.state === 'running') return `${is}; espera a que termine`;
        open.delete(i.n);
        return `listo, descarté la investigación ${i.n} (${i.contact.name})`;
      }
      if (verb) {
        if (i.state !== 'draft') return `${is}; no hay borrador que enviar`;
        // The owner approved: sent now, regardless of shadow and hours; never while paused.
        if (paused()) return `estás en pausa: no envié el borrador ${i.n}. Manda /sigue y luego /investigar si ${i.n}`;
        if (!(await send(i.jid, i.bubbles))) return `no envié el borrador ${i.n}: lo bloqueó el filtro de secretos`;
        open.delete(i.n);
        return 'enviado';
      }
      if (i.state !== 'pending-credential' && i.state !== 'failed') return `${is}; solo se reintenta una en espera o fallida`;
      start(i);
      return null;
    },
  };
}
