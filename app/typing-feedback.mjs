// All notes are locally synthesized. No AudioContext is created until opt-in.
const soundKey = 'noveltype-impact-sound';
let soundEnabled = false, audio = null, lastTick = -Infinity;
const voices = new Set();
function silence() {
  for (const voice of voices) {
    try { voice.stop(); } catch { /* Already finished. */ }
  }
  voices.clear();
}
function note(frequency, end, duration, volume, delay = 0, wave = 'sine') {
  if (voices.size >= 12) return;
  const start = audio.currentTime + delay;
  const source = audio.createOscillator(), gain = audio.createGain();
  source.type = wave;
  source.frequency.setValueAtTime(frequency, start);
  source.frequency.exponentialRampToValueAtTime(end, start + duration);
  gain.gain.setValueAtTime(.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + .002);
  gain.gain.exponentialRampToValueAtTime(.0001, start + duration);
  source.connect(gain).connect(audio.destination);
  voices.add(source);
  source.onended = () => { voices.delete(source); source.disconnect(); gain.disconnect(); };
  source.start(start); source.stop(start + duration + .002);
}
export function playImpact(kind, combo = 0) {
  if (!soundEnabled || document.hidden || !window.AudioContext) return;
  try {
    if (kind === 'key') {
      const now = performance.now();
      if (now - lastTick < 24) return;
      lastTick = now;
    }
    if (!audio || audio.state === 'closed') audio = new AudioContext({latencyHint:'interactive'});
    if (audio.state === 'suspended') void audio.resume().catch(() => {});
    if (kind === 'victory' || kind === 'complete') {
      const notes = kind === 'victory' ? [392, 494, 587, 784, 988] : [523, 659, 784];
      notes.forEach((hz, i) => note(hz, hz, .19, .047, i * .068));
    } else if (kind === 'miss') {
      note(195, 110, .092, .051, 0, 'triangle');
    } else if (kind === 'hit' || kind === 'word') {
      const hz = [392, 440, 494, 587, 659][Math.max(0, combo - 1) % 5];
      note(hz, hz * 1.01, .108, .042);
      note(170, 85, .059, .054, 0, 'triangle');
      if (kind === 'hit' || (combo > 0 && combo % 5 === 0)) note(hz * 1.5, hz * 1.5, .14, .033, .046);
    } else {
      note(485, 155, .035, .039, 0, 'triangle');
      note(1580, 795, .013, .016);
    }
  } catch { /* A disabled or disconnected sound device must not interrupt typing. */ }
}
function bindSound() {
  const input = document.getElementById('sound-preference');
  if (!input) return;
  try { soundEnabled = localStorage.getItem(soundKey) === 'on'; } catch {}
  input.checked = soundEnabled;
  input.addEventListener('change', () => {
    soundEnabled = input.checked;
    try { localStorage.setItem(soundKey, soundEnabled ? 'on' : 'off'); } catch {}
    if (soundEnabled) playImpact('word', 1);
    else {
      silence();
      if (audio) { void audio.close().catch(() => {}); audio = null; }
    }
  });
  window.addEventListener('blur', silence);
  document.addEventListener('visibilitychange', () => { if (document.hidden) silence(); });
}
if (typeof document !== 'undefined') bindSound();

function ornament(name) {
  const element = document.createElement('span');
  element.className = name;
  element.setAttribute('aria-hidden','true');
  return element;
}

/** One stable HUD, up to four letter echoes. Never read layout or edit text here. */
export function createTypingFeedback({panel}) {
  const badge = ornament('typing-feedback'), accent = ornament('typing-feedback-accent');
  badge.hidden = true;
  panel.querySelector('.typing-bottom').append(badge);
  panel.append(accent);
  const meter = panel.id === 'typing-panel' ? document.getElementById('typing-streak') : null;
  const count = ornament('streak-count'), bars = ornament('streak-bars');
  const segments = Array.from({length:5}, () => ornament('streak-segment'));
  bars.append(...segments);
  if (meter) {
    meter.title = '连续正确输入的单词数，每五词点亮一轮';
    meter.replaceChildren(count, bars);
  }
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  const animations = new Map();
  let words = 0, lastWordEnd = 0, finished = false, cursor = 0;
  function mode() {
    const setting = document.documentElement.dataset.motion;
    return setting === 'off' ? 'off' : media.matches || setting === 'reduced' ? 'reduced' : 'full';
  }
  function stop(slot) {
    const active = animations.get(slot);
    if (!active) return;
    animations.delete(slot);
    active.animation.cancel();
    active.cleanup?.();
  }
  function cancel() { for (const slot of animations.keys()) stop(slot); }
  function animate(slot, node, keyframes, duration, cleanup) {
    if (mode() !== 'full' || !node?.animate) return;
    stop(slot);
    const animation = node.animate(keyframes, {id:'impact-'+slot, duration, easing:'cubic-bezier(.19,.8,.28,1)'});
    animations.set(slot, {animation,cleanup});
    animation.finished.then(() => {
      if (animations.get(slot)?.animation === animation) {
        animations.delete(slot);
        cleanup?.();
      }
    }).catch(() => {});
  }
  function strike(node, wrong, charged) {
    if (mode() !== 'full' || !node?.animate) return;
    // Native text stays inline, so caret geometry and wrapping never change.
    const slot = 'key' + (cursor++ % 4);
    stop(slot);
    const previous = node.dataset.impactSlot;
    if (previous) stop(previous);
    node.dataset.impactSlot = slot;
    node.dataset.strike = node.textContent;
    node.dataset.impact = wrong ? 'miss' : charged ? 'charge' : 'key';
    animate(slot, node, [{opacity:.68},{opacity:1,offset:.24},{opacity:1}], charged ? 350 : 245, () => {
      delete node.dataset.strike;
      delete node.dataset.impact;
      delete node.dataset.impactSlot;
    });
  }
  function displayCombo() {
    if (!meter) return;
    meter.dataset.words = String(words);
    meter.dataset.charged = String(words >= 5);
    count.textContent = words > 999 ? '999+' : '×' + words;
    const active = words ? (words - 1) % 5 + 1 : 0;
    segments.forEach((node, index) => node.classList.toggle('is-lit', index < active));
  }
  function preferenceChanged() {
    cancel();
    if (mode() === 'off') badge.hidden = true;
  }
  displayCombo();
  window.addEventListener('noveltype:motion-change', preferenceChanged);
  media.addEventListener('change', preferenceChanged);
  return {
    reset() {
      cancel();
      words = lastWordEnd = 0; finished = false; badge.hidden = true;
      displayCombo();
    },
    input({before, value, target, complete, error, nodes, correct}) {
      if (finished && before === '') { lastWordEnd = 0; finished = false; badge.hidden = true; }
      if (before === value) return;
      const appended = value.length > before.length && value.startsWith(before);
      if (error) {
        words = 0;
        displayCombo(); badge.hidden = true;
        if (appended) strike(nodes?.[Array.from(value).length - 1], true, false);
        playImpact('miss');
        return;
      }
      let word = false;
      if (appended) {
        const length = Array.from(value).length;
        const boundary = /[\p{L}\p{N}][\s.,!?;:]$/u.test(value) || (complete && /[\p{L}\p{N}]$/u.test(value));
        word = boundary && value.length > lastWordEnd && (correct === undefined
          ? value.toLowerCase() === target.slice(0,value.length).toLowerCase() : correct === length);
        if (word) {
          words++; lastWordEnd = value.length;
          displayCombo();
          badge.textContent = words > 1 ? words+' 词连击' : '节奏很好';
          badge.hidden = mode() === 'off';
          animate('word', badge, [{transform:'translateY(4px)',opacity:.4},{transform:'translateY(0)',opacity:1}], 210);
          animate('combo', count, [{transform:'scale(.86)'},{transform:'scale(1.24)',offset:.34},{transform:'scale(1)'}], 240);
          if (words % 5 === 0) animate('charge', bars, [{transform:'scaleY(.7)'},{transform:'scaleY(1.65)',offset:.38},{transform:'scaleY(1)'}], 330);
        }
        strike(nodes?.[length - 1], false, word);
      }
      if (complete) {
        finished = true;
        badge.textContent = '本段完成 ✓';
        badge.hidden = mode() === 'off';
        animate('complete',meter,[{transform:'scale(.93)'},{transform:'scale(1.1)',offset:.25},{transform:'scale(1)'}],450);
        animate('line',accent,[{transform:'scaleX(0)',opacity:1},{transform:'scaleX(1)',opacity:1,offset:.45},{transform:'scaleX(1)',opacity:0}],580);
        playImpact('complete');
      } else if (appended) playImpact(word ? 'word' : 'key', words);
    }
  };
}
