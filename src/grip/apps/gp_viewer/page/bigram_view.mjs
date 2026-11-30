// GRIP viewer, Bigrams view: the v2 bigram table, browsed one note at a time (docs/design_spec_v2.md).
//   fretboard: click a spot = start a phrase there. With an interval picked, the places its note can sit are
//              marked (green comfy, amber stretch, grey the hand moves; blue while blind): click one to list
//              only that place.
//   controls:  the first note's finger, Undo / Clear, the blind switch, how many bigrams are marked
//   intervals: every interval the next note can be, from the phrase's last note
//   rows:      the picked interval at every place it can sit, with every finger: what the fretting hand model
//              says (state, gap against the pair's comfy and clean max, hand shift, price), your mark, Pick
//   phrase:    the notes picked so far as a tab, with fingers and what each move costs
// Pick makes that note the current one, so a phrase grows note by note.
// Blind = the case study: the model's verdict is hidden and rows aren't sorted by price; mark each bigram
// comfy / stretch / no, then switch blind off to see where you and the model disagree.
// Round mode: Claude's picked bigrams (configs/gp_viewer/bigram_round_*.yaml), one at a time, always blind.
// Each mark saves at once and jumps to the next unmarked one, so a round can stop any time and pick up where it
// left off. "Results so far" lists where the marks made so far disagree with the model.
// No strokes yet (the picking hand half of the table isn't built). viewer.mjs calls setupBigramView once at start.
import { drawFretboard } from '/fretboard.mjs';

// What viewer.mjs shares, set once by setupBigramView
let element, postJson, remember, recall;

const FINGER_NAMES = ['open', 'index', 'middle', 'ring', 'pinky'];  // finger n = FINGER_NAMES[n]
const MARKS = ['comfy', 'stretch', 'no'];
const MARK_TITLES = {
  comfy: 'Comfy: no effort', stretch: 'Stretch: I can hold it, but it costs', no: "No: I can't hold it, the hand has to move",
};
const VERDICT_LABELS = { comfy: 'comfy', stretch: 'stretch', hand_moves: 'hand moves' };
const STATE_LABELS = {
  open: 'open string', same_finger: 'same finger', crossed: 'fingers cross', squeeze: 'squeeze', comfy: 'comfy',
  stretch: 'stretch', past_clean_max: 'past clean max',
};
// Verdicts from best to worst: a place on the fretboard is coloured by the best one among its fingers
const VERDICT_ORDER = ['comfy', 'stretch', 'hand_moves'];
// Characters per note in the phrase tab
const PHRASE_COLUMN_WIDTH = 5;
// Earlier phrase notes are drawn faint on the fretboard
const EARLIER_NOTE_OPACITY = 0.35;

const view = {
  guitar: null,     // { tuning, highest_fret }: the guitar the bigrams are priced on
  phrase: [],       // the notes picked so far: { string, fret, finger, price, verdict } (price / verdict: the move into it)
  history: [],      // earlier phrases, newest last (Undo)
  next: null,       // /api/bigrams/next for the phrase's last note: { note, intervals: [{ interval, rows }] }
  interval: null,   // the picked interval
  spot: null,       // { string, fret }: only this place's rows are listed
  marks: {},        // bigram key → { mark, verdict, state, price, agrees }
  counts: { marked: 0, disagree: 0 },
  blind: false,
  round: null,          // /api/bigrams/round: { name, bigrams: [{ bigram, group, previous, next }] }
  roundOn: false,       // Round mode shows instead of the browsing
  roundIndex: 0,        // the round's bigram on show
  roundResults: false,  // the results table shows
};
// Round mode keys (case-insensitive): mnemonic letter + a number on the left hand
const ROUND_MARK_KEYS = { c: 'comfy', 1: 'comfy', s: 'stretch', 2: 'stretch', n: 'no', 3: 'no' };

/** A bigram's name in the marks file: "string:fret:finger>string:fret:finger". */
function bigramKey(previous, next) {
  return [previous, next].map((note) => `${note.string}:${note.fret}:${note.finger}`).join('>');
}

/** "string 2 fret 8", or "string 2 open". */
function placeText(note) {
  return `string ${note.string} ${note.fret === 0 ? 'open' : `fret ${note.fret}`}`;
}

function currentNote() {
  return view.phrase.at(-1) ?? null;
}

function pickedRows() {
  return view.next?.intervals.find((entry) => entry.interval === view.interval)?.rows ?? [];
}

/** One HTML element with a class, text and attributes. */
function node(tag, { className = '', text = '', ...attributes } = {}) {
  const made = document.createElement(tag);
  if (className) made.className = className;
  if (text !== '') made.textContent = text;
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  return made;
}

// ---- Changing the phrase ----

function keepForUndo() {
  view.history.push(view.phrase.map((note) => ({ ...note })));
}

/** Fetch what can follow the phrase's last note, then draw. Keeps the picked interval if it's still on offer. */
async function loadNext() {
  remember('bigramPhrase', JSON.stringify(view.phrase));
  const current = currentNote();
  view.next = null;
  view.spot = null;
  if (current) {
    const query = new URLSearchParams({ string: current.string, fret: current.fret, finger: current.finger });
    const reply = await (await fetch(`/api/bigrams/next?${query}`)).json();
    if (reply.error) {
      element('bigram-rows-hint').textContent = reply.error;
    } else {
      view.next = reply;
    }
  }
  if (!view.next?.intervals.some((entry) => entry.interval === view.interval)) view.interval = null;
  draw();
}

function startAt(string, fret) {
  keepForUndo();
  const finger = fret === 0 ? 0 : Number(recall('bigramFirstFinger', '1'));
  view.phrase = [{ string, fret, finger, price: 0, verdict: null }];
  loadNext();
}

function setFirstFinger(finger) {
  keepForUndo();
  remember('bigramFirstFinger', String(finger));
  view.phrase = [{ ...view.phrase[0], finger }];
  loadNext();
}

function pick(row) {
  keepForUndo();
  view.phrase.push({ string: row.string, fret: row.fret, finger: row.finger, price: row.price, verdict: row.verdict });
  loadNext();
}

function undo() {
  if (!view.history.length) return;
  view.phrase = view.history.pop();
  loadNext();
}

function clear() {
  if (!view.phrase.length) return;
  keepForUndo();
  view.phrase = [];
  loadNext();
}

/** Mark the bigram from the current note to a row's note; the same mark again takes it away. */
async function setMark(row, mark) {
  const key = bigramKey(currentNote(), row);
  const reply = await postJson('/api/bigrams/mark', {
    previous: currentNote(), next: { string: row.string, fret: row.fret, finger: row.finger },
    mark: view.marks[key]?.mark === mark ? null : mark,
  });
  if (reply.error) {
    element('bigram-rows-hint').textContent = reply.error;
    return;
  }
  takeMarks(reply);
  drawRows();
  drawControls();
}

function takeMarks(reply) {
  view.marks = reply.marks;
  view.counts = { marked: reply.marked, disagree: reply.disagree };
}

// ---- Drawing ----

function draw() {
  element('bigram-view').classList.toggle('round-on', view.roundOn);
  element('bigram-round').hidden = !view.roundOn;
  element('bigram-round-toggle').setAttribute('aria-pressed', String(view.roundOn));
  drawControls();
  if (view.roundOn) {
    drawRound();
    return;
  }
  drawBoard();
  drawIntervals();
  drawRows();
  drawPhrase();
}

/** The best verdict among a place's fingers, for each place the picked interval can sit: "string:fret" → verdict. */
function bestVerdictPerPlace() {
  const best = new Map();
  for (const row of pickedRows()) {
    const place = `${row.string}:${row.fret}`;
    const known = best.get(place);
    if (!known || VERDICT_ORDER.indexOf(row.verdict) < VERDICT_ORDER.indexOf(known)) best.set(place, row.verdict);
  }
  return best;
}

function drawBoard() {
  if (!view.guitar) return;
  const places = bestVerdictPerPlace();
  const marks = [];
  for (const [place, verdict] of places) {
    const [string, fret] = place.split(':').map(Number);
    marks.push({ string, fret, finger: null, kind: view.blind ? 'option-blind' : `option-${verdict}`, opacity: 0.9 });
  }
  view.phrase.forEach((note, index) => {
    const last = index === view.phrase.length - 1;
    marks.push({ string: note.string, fret: note.fret, finger: note.finger || null, kind: last ? 'current' : 'previous',
                 opacity: last ? 1 : EARLIER_NOTE_OPACITY });
  });
  drawFretboard(element('bigram-fretboard'), {
    tuning: view.guitar.tuning, highestFret: view.guitar.highest_fret, marks,
    onSpotClick: (string, fret) => {
      // A place the picked interval can sit: list only its rows (again = all rows). Anywhere else: start there
      if (places.has(`${string}:${fret}`)) {
        view.spot = view.spot?.string === string && view.spot?.fret === fret ? null : { string, fret };
        drawRows();
      } else {
        startAt(string, fret);
      }
    },
  });
}

function drawControls() {
  const current = currentNote();
  element('bigram-current').textContent = current
    ? `${placeText(current)}${current.finger ? ` · ${FINGER_NAMES[current.finger]}` : ''}`
    : 'Click a spot on the fretboard to start';
  // The first note's finger is yours to set; later notes get theirs from the row you picked
  const firstNoteOnly = view.phrase.length === 1 && current.fret > 0;
  for (const button of element('bigram-fingers').querySelectorAll('button')) {
    button.disabled = !firstNoteOnly;
    button.setAttribute('aria-pressed', String(Boolean(current) && Number(button.dataset.finger) === current.finger));
  }
  element('bigram-undo').disabled = !view.history.length;
  element('bigram-clear').disabled = !view.phrase.length;
  element('bigram-blind').checked = view.blind;
  const { marked, disagree } = view.counts;
  element('bigram-marks-summary').textContent = view.blind
    ? `${marked} marked`
    : `${marked} marked · ${disagree} where you and the model disagree`;
}

function drawIntervals() {
  const buttons = (view.next?.intervals ?? []).map(({ interval, rows }) => {
    const best = VERDICT_ORDER.find((verdict) => rows.some((row) => row.verdict === verdict));
    const button = node('button', {
      type: 'button', text: interval > 0 ? `+${interval}` : String(interval).replace('-', '−'),
      className: view.blind ? '' : `best-${best}`, 'aria-pressed': String(interval === view.interval),
      title: `${interval} semitones from the current note`,
    });
    button.onclick = () => {
      view.interval = interval;
      view.spot = null;
      draw();
    };
    return button;
  });
  element('bigram-intervals').replaceChildren(node('span', { className: 'hint', text: 'next note' }), ...buttons);
  element('bigram-intervals').hidden = !buttons.length;
}

/** The mark buttons of one row. */
function markButtons(row) {
  const record = view.marks[bigramKey(currentNote(), row)];
  const group = node('div', { className: 'segmented bigram-mark' });
  for (const mark of MARKS) {
    const button = node('button', { type: 'button', text: mark, title: MARK_TITLES[mark], 'aria-pressed': String(record?.mark === mark) });
    button.onclick = () => setMark(row, mark);
    group.append(button);
  }
  return group;
}

function drawRows() {
  const table = element('bigram-rows');
  const hint = element('bigram-rows-hint');
  let rows = pickedRows();
  if (view.spot) rows = rows.filter((row) => row.string === view.spot.string && row.fret === view.spot.fret);
  table.hidden = !rows.length;
  if (!currentNote()) hint.textContent = '';
  else if (view.interval === null) hint.textContent = 'Pick an interval above to see every way its note can be played.';
  else hint.textContent = view.spot ? `Only ${placeText(view.spot)}: click it again on the fretboard for every place.` : '';
  if (!rows.length) return;

  // Blind: by place then finger, so the order gives nothing away. Otherwise cheapest first
  const byPlace = (a, b) => a.string - b.string || a.fret - b.fret || a.finger - b.finger;
  rows = [...rows].sort(view.blind ? byPlace : (a, b) => a.price - b.price || byPlace(a, b));
  const headers = view.blind ? ['where', 'finger', 'your mark', ''] : ['where', 'finger', 'model', 'gap', 'hand moves', 'price', 'your mark', ''];
  const head = node('tr');
  for (const header of headers) head.append(node('th', { text: header }));

  const body = rows.map((row) => {
    const record = view.marks[bigramKey(currentNote(), row)];
    const line = node('tr', { className: !view.blind && record && !record.agrees ? 'disagrees' : '' });
    line.append(node('td', { text: placeText(row) }), node('td', { text: FINGER_NAMES[row.finger] }));
    if (!view.blind) {
      const verdict = node('td');
      verdict.append(node('span', { className: `bigram-verdict verdict-${row.verdict}`, text: VERDICT_LABELS[row.verdict] }),
                     node('span', { className: 'hint', text: ` ${STATE_LABELS[row.state]}` }));
      const gap = row.gap_mm === null ? ''
        : `${row.gap_mm.toFixed(0)} mm (comfy ${row.comfy_mm.toFixed(0)} · max ${row.clean_max_mm.toFixed(0)})`;
      line.append(verdict, node('td', { text: gap }),
                  node('td', { text: row.hand_shift_mm > 0 ? `${row.hand_shift_mm.toFixed(0)} mm` : '' }),
                  node('td', { className: 'number', text: row.price.toFixed(2) }));
    }
    const marks = node('td');
    marks.append(markButtons(row));
    const pickCell = node('td');
    const pickButton = node('button', { type: 'button', text: 'Pick', title: 'Make this the current note' });
    pickButton.onclick = () => pick(row);
    pickCell.append(pickButton);
    line.append(marks, pickCell);
    return line;
  });
  table.tHead.replaceChildren(head);
  table.tBodies[0].replaceChildren(...body);
}

/** Notes as tab lines: one per string (string 1 on top), then their fingers. */
function tabLines(notes) {
  const lines = view.guitar.tuning.map((_, index) => {
    const cells = notes.map((note) => (note.string === index + 1 ? `-${note.fret}` : '').padEnd(PHRASE_COLUMN_WIDTH, '-'));
    return `${index + 1} |${cells.join('')}-|`;
  });
  lines.push(lineUnderTab(notes, (note) => note.finger));
  return lines;
}

/** A line under tab lines: text(note, index) under each note's column. */
function lineUnderTab(notes, text) {
  return `   ${notes.map((note, index) => ` ${text(note, index)}`.padEnd(PHRASE_COLUMN_WIDTH)).join('')}`;
}

/** The phrase as a tab: one line per string (string 1 on top), then fingers, then what each move cost. */
function drawPhrase() {
  const pane = element('bigram-phrase');
  if (!view.phrase.length || !view.guitar) {
    pane.textContent = '';
    element('bigram-phrase-total').textContent = '';
    return;
  }
  const lines = tabLines(view.phrase);
  if (!view.blind) lines.push(lineUnderTab(view.phrase, (note, index) => (index === 0 ? '' : note.price.toFixed(1))));
  pane.textContent = lines.join('\n');
  const total = view.phrase.reduce((sum, note) => sum + note.price, 0);
  element('bigram-phrase-total').textContent = view.blind ? 'fingers under the tab'
    : `fingers, then what each move costs the fretting hand · total ${total.toFixed(2)}`;
}

// ---- Round mode ----

function roundBigram() {
  return view.round?.bigrams[view.roundIndex] ?? null;
}

function roundMarkOf(entry) {
  return view.marks[entry.bigram]?.mark ?? null;
}

/** The first unmarked bigram from index on (wrapping round), or null if every one is marked. */
function nextUnmarked(index) {
  const count = view.round.bigrams.length;
  for (let step = 0; step < count; step += 1) {
    const candidate = (index + step) % count;
    if (!roundMarkOf(view.round.bigrams[candidate])) return candidate;
  }
  return null;
}

/** Turn Round mode on (loading the round fresh, opening at the first unmarked bigram) or off. */
async function setRoundOn(on) {
  view.roundOn = on;
  remember('bigramRound', on ? '1' : '0');
  if (on) {
    const reply = await (await fetch('/api/bigrams/round')).json();
    if (reply.error) {
      view.roundOn = false;
      element('bigram-marks-summary').textContent = reply.error;
      return;
    }
    view.round = reply;
    const unmarked = nextUnmarked(0);
    view.roundIndex = unmarked ?? 0;
    view.roundResults = unmarked === null;
  }
  draw();
}

/** Mark the bigram on show, then jump to the next unmarked one (or the results once every one is marked). */
async function setRoundMark(mark) {
  const entry = roundBigram();
  if (!entry) return;
  const reply = await postJson('/api/bigrams/mark', { previous: entry.previous, next: entry.next, mark });
  if (reply.error) {
    element('bigram-round-move').textContent = reply.error;
    return;
  }
  takeMarks(reply);
  const unmarked = nextUnmarked(view.roundIndex + 1);
  if (unmarked === null) view.roundResults = true;
  else view.roundIndex = unmarked;
  draw();
}

function stepRound(step) {
  const count = view.round.bigrams.length;
  view.roundIndex = (view.roundIndex + step + count) % count;
  draw();
}

function drawRound() {
  const entry = roundBigram();
  if (!entry || !view.guitar) return;
  const count = view.round.bigrams.length;
  const marked = view.round.bigrams.filter(roundMarkOf).length;
  element('bigram-round-progress').textContent = marked === count
    ? `${view.round.name}: all ${count} marked 🎉`
    : `${view.round.name}: ${marked} / ${count} marked · showing ${view.roundIndex + 1}`;

  // The bigram: first note faint, second note bright, fingers in the dots
  const { previous, next } = entry;
  drawFretboard(element('bigram-fretboard'), {
    tuning: view.guitar.tuning, highestFret: view.guitar.highest_fret,
    marks: [{ ...previous, kind: 'previous', opacity: 0.6 }, { ...next, kind: 'current' }],
    onSpotClick: () => {},
  });
  element('bigram-round-move').textContent =
    `${placeText(previous)} ${FINGER_NAMES[previous.finger]}  →  ${placeText(next)} ${FINGER_NAMES[next.finger]}`;
  element('bigram-round-tab').textContent = tabLines([previous, next]).join('\n');

  const current = roundMarkOf(entry);
  const buttons = MARKS.map((mark) => {
    const button = node('button', { type: 'button', text: mark, title: MARK_TITLES[mark], 'aria-pressed': String(current === mark) });
    button.onclick = () => setRoundMark(mark);
    return button;
  });
  element('bigram-round-marks').replaceChildren(...buttons);
  element('bigram-round-results-toggle').setAttribute('aria-pressed', String(view.roundResults));
  drawRoundResults();
}

/** Where the round's marks so far disagree with the model: mark, verdict, why. */
function drawRoundResults() {
  const pane = element('bigram-round-results');
  pane.hidden = !view.roundResults;
  if (!view.roundResults) return;
  const markedEntries = view.round.bigrams.filter(roundMarkOf);
  const disagreeing = markedEntries.filter((entry) => !view.marks[entry.bigram].agrees);
  element('bigram-round-results-summary').textContent =
    `${markedEntries.length} marked · ${disagreeing.length} where you and the model disagree`;
  const head = node('tr');
  for (const header of ['bigram', 'group', 'your mark', 'model', 'why']) head.append(node('th', { text: header }));
  const rows = disagreeing.map((entry) => {
    const record = view.marks[entry.bigram];
    const line = node('tr');
    const verdict = node('td');
    verdict.append(node('span', { className: `bigram-verdict verdict-${record.verdict}`, text: VERDICT_LABELS[record.verdict] }));
    line.append(
      node('td', { text: `${placeText(entry.previous)} ${FINGER_NAMES[entry.previous.finger]} → ${placeText(entry.next)} ${FINGER_NAMES[entry.next.finger]}` }),
      node('td', { text: entry.group }), node('td', { text: record.mark }), verdict,
      node('td', { className: 'hint', text: STATE_LABELS[record.state] }),
    );
    return line;
  });
  const table = element('bigram-round-results-table');
  table.tHead.replaceChildren(head);
  table.tBodies[0].replaceChildren(...rows);
  table.hidden = !rows.length;
}

/** c / s / n (or 1 / 2 / 3) mark, ← / → step; only in Round mode, never while typing or with a modifier held. */
function setupRoundKeys() {
  document.addEventListener('keydown', (event) => {
    if (!view.roundOn || !document.body.classList.contains('bigram-mode')) return;
    if (event.target.closest('input, select, textarea, dialog') || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    const mark = ROUND_MARK_KEYS[key];
    if (mark) {
      event.preventDefault();
      setRoundMark(mark);
    } else if (key === 'arrowleft' || key === 'arrowright') {
      event.preventDefault();
      stepRound(key === 'arrowright' ? 1 : -1);
    }
  });
}

// ---- Page wiring ----

/** Called by viewer.mjs each time the Bigrams view shows: the first time, load the guitar, the marks and the last phrase. */
async function enter() {
  if (!view.guitar) {
    const reply = await (await fetch('/api/bigrams/marks')).json();
    if (reply.error) {
      element('bigram-current').textContent = reply.error;
      return;
    }
    view.guitar = reply.guitar;
    takeMarks(reply);
    try { view.phrase = JSON.parse(recall('bigramPhrase', '[]')); } catch { view.phrase = []; }
    await loadNext();
    if (recall('bigramRound', '0') === '1') {
      await setRoundOn(true);
      return;
    }
  }
  draw();
}

/**
 * Take what viewer.mjs shares and wire the view's controls.
 *
 * Returns { enter } for viewer.mjs.
 */
export function setupBigramView(viewer) {
  ({ element, postJson, remember, recall } = viewer);
  view.blind = recall('bigramBlind', '0') === '1';
  for (const button of element('bigram-fingers').querySelectorAll('button')) {
    button.onclick = () => setFirstFinger(Number(button.dataset.finger));
  }
  element('bigram-undo').onclick = undo;
  element('bigram-clear').onclick = clear;
  element('bigram-blind').onchange = (event) => {
    view.blind = event.target.checked;
    remember('bigramBlind', view.blind ? '1' : '0');
    draw();
  };
  element('bigram-round-toggle').onclick = () => setRoundOn(!view.roundOn);
  element('bigram-round-back').onclick = () => stepRound(-1);
  element('bigram-round-skip').onclick = () => stepRound(1);
  element('bigram-round-results-toggle').onclick = () => {
    view.roundResults = !view.roundResults;
    draw();
  };
  setupRoundKeys();
  return { enter };
}
