import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgentOutput, parseExecutionOutput, parseJobOutput } from './parse.js';

test('bubbles split by ---, none blocks', () => {
  const out = parseAgentOutput('REPLY:\nhola\n---\nya quedó\nsegunda linea\nHANDOFF: none\nIMPLEMENT: none\n');
  assert.deepEqual(out, { bubbles: ['hola', 'ya quedó\nsegunda linea'], handoff: null, implement: null, approve: null });
});

test('REPLY: (none) -> []', () => {
  const out = parseAgentOutput('REPLY: (none)\nHANDOFF: none\nIMPLEMENT: none');
  assert.deepEqual(out.bubbles, []);
});

test('tolerates CRLF and surrounding spaces', () => {
  const out = parseAgentOutput('  \r\nREPLY:\r\n hola \r\n  ---  \r\nadios\r\nHANDOFF:  none \r\nIMPLEMENT: none  \r\n');
  assert.deepEqual(out.bubbles, ['hola', 'adios']);
  assert.equal(out.handoff, null);
  assert.equal(out.implement, null);
});

test('handoff block', () => {
  const out = parseAgentOutput([
    'REPLY: (none)',
    'HANDOFF:',
    'type: identity',
    'blocking: true',
    'contact: Dalia',
    'summary: preguntó si soy bot: dice "x"',
    'IMPLEMENT: none',
  ].join('\n'));
  assert.equal(out.handoff.type, 'identity');
  assert.equal(out.handoff.blocking, true);
  assert.deepEqual(out.handoff.fields, {
    type: 'identity', blocking: 'true', contact: 'Dalia', summary: 'preguntó si soy bot: dice "x"',
  });
  assert.equal(out.handoff.raw, 'type: identity\nblocking: true\ncontact: Dalia\nsummary: preguntó si soy bot: dice "x"');
});

test('handoff blocking false', () => {
  const out = parseAgentOutput('REPLY:\nok\nHANDOFF:\ntype: bug\nblocking: false\nIMPLEMENT: none');
  assert.equal(out.handoff.blocking, false);
});

test('implement block keeps multiline spec with code fences', () => {
  const spec = [
    '## Project',
    'acme-web @ /x (branch y)',
    '',
    '```',
    'npm test',
    '---',
    'REPLY: not a block',
    '```',
    '  indented line',
  ].join('\n');
  const out = parseAgentOutput(`REPLY:\nva\nHANDOFF: none\nIMPLEMENT:\nsummary: fix label\nspec:\n${spec}\n`);
  assert.deepEqual(out.implement, { summary: 'fix label', spec });
});

test('missing REPLY throws', () => {
  assert.throws(() => parseAgentOutput('HANDOFF: none\nIMPLEMENT: none'), /REPLY/);
  assert.throws(() => parseAgentOutput(''), /REPLY/);
});

test('IMPLEMENT without spec throws', () => {
  assert.throws(() => parseAgentOutput('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nsummary: x'), /spec/);
});

test('parseJobOutput deployed', () => {
  const out = parseJobOutput('RESULT: deployed\r\nREPORT:\nmerged PR 12\nCI green\nUSER_MESSAGE:\nListo ya quedó\n---\nme confirmas?\n');
  assert.deepEqual(out, { result: 'deployed', report: 'merged PR 12\nCI green', bubbles: ['Listo ya quedó', 'me confirmas?'] });
});

test('parseJobOutput failed with no user message', () => {
  const out = parseJobOutput('RESULT: failed\nREPORT:\ntests broke\nUSER_MESSAGE: (none)');
  assert.deepEqual(out, { result: 'failed', report: 'tests broke', bubbles: [] });
});

test('parseJobOutput accepts all results', () => {
  for (const r of ['failed', 'rolled-back', 'blocked-credentials', 'not-small']) {
    assert.equal(parseJobOutput(`RESULT: ${r}\nREPORT:\nx\nUSER_MESSAGE: (none)`).result, r);
  }
  assert.equal(parseJobOutput('RESULT: deployed\nREPORT:\nx\nUSER_MESSAGE:\nListo').result, 'deployed');
});

test('parseJobOutput invalid result throws', () => {
  assert.throws(() => parseJobOutput('RESULT: maybe\nREPORT:\nx\nUSER_MESSAGE: (none)'), /RESULT/);
  assert.throws(() => parseJobOutput('REPORT:\nx'), /RESULT/);
});

// --- review corrections ---
const A = (s) => () => parseAgentOutput(s);

test('missing HANDOFF or IMPLEMENT, or wrong order, throws', () => {
  assert.throws(A('REPLY:\nhola\nIMPLEMENT: none'), /HANDOFF/);
  assert.throws(A('REPLY:\nhola\nHANDOFF: none'), /IMPLEMENT/);
  assert.throws(A('REPLY:\nhola\nIMPLEMENT: none\nHANDOFF: none'), /HANDOFF|IMPLEMENT/);
});

test('non-empty text before REPLY throws', () => {
  assert.throws(A('claro, aqui va:\nREPLY: (none)\nHANDOFF: none\nIMPLEMENT: none'), /before/);
});

test('handoff type required and validated', () => {
  assert.throws(A('REPLY: (none)\nHANDOFF:\nblocking: true\nIMPLEMENT: none'), /type/);
  assert.throws(A('REPLY: (none)\nHANDOFF:\ntype: party\nIMPLEMENT: none'), /type/);
});

test('handoff blocking optional but strict', () => {
  const out = parseAgentOutput('REPLY: (none)\nHANDOFF:\ntype: action\nIMPLEMENT: none');
  assert.equal(out.handoff.blocking, false);
  assert.throws(A('REPLY: (none)\nHANDOFF:\ntype: bug\nblocking: yes\nIMPLEMENT: none'), /blocking/);
  assert.throws(A('REPLY: (none)\nHANDOFF:\ntype: bug\nblocking: TRUE\nIMPLEMENT: none'), /blocking/);
});

test('inline HANDOFF value other than none throws', () => {
  assert.throws(A('REPLY: (none)\nHANDOFF: type: bug\nIMPLEMENT: none'), /HANDOFF/);
});

test('implement requires non-empty summary and spec', () => {
  assert.throws(A('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nspec:\nx'), /summary/);
  assert.throws(A('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nsummary:   \nspec:\nx'), /summary/);
  assert.throws(A('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nsummary: x\nspec:\n  \n'), /spec/);
});

test('only exact (none) means no reply', () => {
  assert.deepEqual(parseAgentOutput('REPLY:\nnone\nHANDOFF: none\nIMPLEMENT: none').bubbles, ['none']);
  assert.deepEqual(parseAgentOutput('REPLY: None\nHANDOFF: none\nIMPLEMENT: none').bubbles, ['None']);
});

test('parseJobOutput requires REPORT and USER_MESSAGE', () => {
  assert.throws(() => parseJobOutput('RESULT: failed\nUSER_MESSAGE: (none)'), /REPORT/);
  assert.throws(() => parseJobOutput('RESULT: failed\nREPORT:\nx'), /USER_MESSAGE/);
});

test('parseJobOutput user message only when deployed', () => {
  assert.throws(() => parseJobOutput('RESULT: failed\nREPORT:\nx\nUSER_MESSAGE:\nya quedo'), /USER_MESSAGE/);
  assert.throws(() => parseJobOutput('RESULT: deployed\nREPORT:\nx\nUSER_MESSAGE: (none)'), /USER_MESSAGE/);
});

const withApprove = (...approve) => ['REPLY:', 'ya quedo aprobada', 'HANDOFF: none', ...approve, 'IMPLEMENT: none'].join('\n');
// The ActionAdapter's id pattern (actions.js idPattern), here an example one.
const ID = /^REQ-\d{1,8}$/;
const parseApprove = (text) => parseAgentOutput(text, { idPattern: ID });

test('APPROVE without an id pattern (actions none()) -> still taken out of the reply, never valid', () => {
  for (const opts of [undefined, { idPattern: null }]) {
    const out = parseAgentOutput(withApprove('APPROVE: REQ-0026'), opts);
    assert.deepEqual(out.bubbles, ['ya quedo aprobada']);
    assert.equal(out.approve.folios, null);
    assert.match(out.approve.error, /no APPROVE action configured/);
  }
  assert.equal(parseAgentOutput(withApprove()).approve, null);
});

test('APPROVE line -> approve.folios; absent -> approve null', () => {
  const out = parseApprove(withApprove('APPROVE: REQ-0026'));
  assert.deepEqual(out.approve, { folios: ['REQ-0026'] });
  assert.deepEqual(out.bubbles, ['ya quedo aprobada']);
  assert.equal(out.handoff, null);
  assert.equal(parseApprove(withApprove()).approve, null);
});

test('APPROVE after a HANDOFF block is not read as a handoff field', () => {
  const out = parseApprove(['REPLY: (none)', 'HANDOFF:', 'type: follow-up', 'blocking: false', 'APPROVE: REQ-26', 'IMPLEMENT: none'].join('\n'));
  assert.deepEqual(out.approve, { folios: ['REQ-26'] });
  assert.equal(out.handoff.fields.APPROVE, undefined);
});

test('APPROVE after IMPLEMENT: none is still seen (never silently dropped)', () => {
  const out = parseApprove('REPLY:\nya quedo\nHANDOFF: none\nIMPLEMENT: none\nAPPROVE: REQ-0026');
  assert.deepEqual(out.approve, { folios: ['REQ-0026'] });
});

test('APPROVE with a comma-separated list -> every folio, in order', () => {
  assert.deepEqual(parseApprove(withApprove('APPROVE: REQ-0027, REQ-0028')).approve, { folios: ['REQ-0027', 'REQ-0028'] });
  assert.deepEqual(parseApprove(withApprove('APPROVE: REQ-1,REQ-2, REQ-3 , REQ-4,REQ-5')).approve, { folios: ['REQ-1', 'REQ-2', 'REQ-3', 'REQ-4', 'REQ-5'] });
});

test('APPROVE list with more than 5 folios or a repeated folio -> refused', () => {
  const six = parseApprove(withApprove('APPROVE: REQ-1, REQ-2, REQ-3, REQ-4, REQ-5, REQ-6')).approve;
  assert.equal(six.folios, null);
  assert.match(six.error, /more than 5/);
  const dup = parseApprove(withApprove('APPROVE: REQ-0027, REQ-0027')).approve;
  assert.equal(dup.folios, null);
  assert.match(dup.error, /repeated/);
});

test('malformed APPROVE -> no folio, with error', () => {
  for (const bad of ['REQ-', 'REQ-0026 y REQ-0027', 'req-0026', '26', 'REQ-123456789', 'REQ-0026; rm', '', 'REQ-0026,', ', REQ-0026', 'REQ-0026,,REQ-0027', 'REQ-0026, garbage']) {
    const out = parseApprove(withApprove(`APPROVE: ${bad}`));
    assert.equal(out.approve.folios, null, bad);
    assert.match(out.approve.error, /malformed/, bad);
  }
});

test('more than one APPROVE -> none of them is used', () => {
  const out = parseApprove(withApprove('APPROVE: REQ-0026', 'APPROVE: REQ-0001'));
  assert.equal(out.approve.folios, null);
  assert.match(out.approve.error, /more than one/);
});

test('an APPROVE-looking line inside the IMPLEMENT spec is spec text', () => {
  const out = parseApprove('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nsummary: x\nspec:\nAPPROVE: REQ-0026');
  assert.equal(out.approve, null);
  assert.equal(out.implement.spec, 'APPROVE: REQ-0026');
});

// --- PROPOSE: an action a work run needs but must not do; honored only with { propose: true } ---

const PROPOSE = ['PROPOSE:', 'what: update the status of record 12 in table orders', 'why: the contact asked to close it',
  'steps:', '1. UPDATE orders SET status = \'closed\' WHERE id = 12;', '2. check: SELECT status FROM orders WHERE id = 12;',
  'risk: low; undo with status = \'open\'', 'message: listo, ya quedó cerrado'];
const withPropose = (...blocks) => ['REPLY:', 'lo preparo', 'HANDOFF:', 'type: action', 'blocking: false', 'summary: cerrar 12', ...blocks.flat(), 'IMPLEMENT: none'].join('\n');
const work = (text) => parseAgentOutput(text, { propose: true });

test('PROPOSE: a valid multi-line block -> one proposal; the handoff ends where PROPOSE starts', () => {
  const out = work(withPropose(PROPOSE));
  assert.deepEqual(out.proposals, [{
    what: 'update the status of record 12 in table orders', why: 'the contact asked to close it',
    steps: '1. UPDATE orders SET status = \'closed\' WHERE id = 12;\n2. check: SELECT status FROM orders WHERE id = 12;',
    risk: 'low; undo with status = \'open\'', message: 'listo, ya quedó cerrado',
  }]);
  assert.deepEqual(out.badProposals, []);
  assert.equal(out.handoff.type, 'action');
  assert.equal(out.handoff.fields.what, undefined);
  assert.deepEqual(out.bubbles, ['lo preparo']);
});

test('PROPOSE: several blocks, optional files, after HANDOFF: none', () => {
  const second = ['PROPOSE:', 'what: export report A', 'why: requested', 'steps: 1. run query Q', 'message: te lo mando', 'files: report-a.xlsx'];
  const out = work(['REPLY:', 'va', 'HANDOFF: none', ...PROPOSE, ...second, 'IMPLEMENT: none'].join('\n'));
  assert.equal(out.handoff, null);
  assert.equal(out.proposals.length, 2);
  assert.equal(out.proposals[1].files, 'report-a.xlsx');
  assert.equal(out.proposals[1].risk, undefined);
});

test('PROPOSE: malformed blocks are dropped with an error; valid ones are kept', () => {
  const missing = ['PROPOSE:', 'what: x', 'why: y', 'steps: 1. z']; // no message
  const inline = ['PROPOSE: do it now'];
  const stray = ['PROPOSE:', 'hello', 'what: x', 'why: y', 'steps: 1. z', 'message: m'];
  const dup = ['PROPOSE:', 'what: x', 'what: again', 'why: y', 'steps: 1. z', 'message: m'];
  const out = work(withPropose(missing, PROPOSE, inline, stray, dup));
  assert.equal(out.proposals.length, 1);
  assert.equal(out.badProposals.length, 4);
  assert.match(out.badProposals[0].error, /message/);
  assert.match(out.badProposals[1].error, /block/);
  assert.match(out.badProposals[2].error, /before the first key/);
  assert.match(out.badProposals[3].error, /repeated/);
  assert.ok(out.badProposals.every((b) => typeof b.raw === 'string'));
});

test('PROPOSE before HANDOFF -> malformed output', () => {
  assert.throws(() => work(['REPLY:', 'va', ...PROPOSE, 'HANDOFF: none', 'IMPLEMENT: none'].join('\n')), /PROPOSE/);
});

test('PROPOSE outside a work run -> ignored (only counted), never a proposal nor handoff fields', () => {
  const out = parseAgentOutput(withPropose(PROPOSE, PROPOSE));
  assert.equal(out.proposals, undefined);
  assert.equal(out.ignoredProposals, 2);
  assert.equal(out.handoff.fields.what, undefined);
  assert.deepEqual(Object.keys(parseAgentOutput('REPLY:\nhola\nHANDOFF: none\nIMPLEMENT: none')), ['bubbles', 'handoff', 'implement', 'approve']);
});

test('a PROPOSE-looking line inside the IMPLEMENT spec is spec text', () => {
  const out = work('REPLY: (none)\nHANDOFF: none\nIMPLEMENT:\nsummary: x\nspec:\nPROPOSE:\nwhat: y');
  assert.deepEqual(out.proposals, []);
  assert.equal(out.implement.spec, 'PROPOSE:\nwhat: y');
});

// --- execution runs (bridge.js: an approved proposal carried out) ---

test('execution output: result, report, files and bubbles', () => {
  const out = parseExecutionOutput([
    'RESULT: done',
    'REPORT:',
    '1. ran the update: 1 row changed',
    '2. checked: estado = 2',
    'FILES:',
    '/tmp/outbox/7/reporte.xlsx',
    '/tmp/outbox/7/resumen.csv',
    'USER_MESSAGE:',
    'listo, ya quedó cerrado',
    '---',
    'te mando el reporte',
  ].join('\n'));
  assert.deepEqual(out, {
    result: 'done',
    report: '1. ran the update: 1 row changed\n2. checked: estado = 2',
    files: ['/tmp/outbox/7/reporte.xlsx', '/tmp/outbox/7/resumen.csv'],
    bubbles: ['listo, ya quedó cerrado', 'te mando el reporte'],
  });
});

test('execution output: FILES none and USER_MESSAGE (none)', () => {
  const out = parseExecutionOutput('RESULT: failed\nREPORT: step 1 failed: table not found\nFILES: none\nUSER_MESSAGE: (none)');
  assert.deepEqual(out, { result: 'failed', report: 'step 1 failed: table not found', files: [], bubbles: [] });
});

for (const [why, text, re] of [
  ['bad result', 'RESULT: deployed\nREPORT: x\nFILES: none\nUSER_MESSAGE: (none)', /RESULT must be one of done\|partial\|failed/],
  ['missing FILES', 'RESULT: done\nREPORT: x\nUSER_MESSAGE: hola', /missing "FILES:"/],
  ['empty FILES', 'RESULT: done\nREPORT: x\nFILES:\nUSER_MESSAGE: hola', /FILES/],
  ['none mixed with paths', 'RESULT: done\nREPORT: x\nFILES:\nnone\n/tmp/a.csv\nUSER_MESSAGE: hola', /FILES/],
  ['empty report', 'RESULT: done\nREPORT:\nFILES: none\nUSER_MESSAGE: hola', /REPORT is empty/],
  ['no USER_MESSAGE', 'RESULT: done\nREPORT: x\nFILES: none', /missing "USER_MESSAGE:"/],
]) {
  test(`execution output malformed: ${why}`, () => assert.throws(() => parseExecutionOutput(text), re));
}
