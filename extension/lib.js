/* Kokoro Reader: text model, sentence chunking, word timing alignment. */
(function (root) {
  'use strict';

  var ABBR = /^(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|inc|ltd|co)\.$/i;
  var INITIALS = /^(?:\p{L}\.){1,4}$/u;
  var ALNUM_G = /[\p{L}\p{N}]/gu;
  var ALNUM_1 = /[\p{L}\p{N}]/u;

  function alnumLen(s) {
    var m = String(s || '').match(ALNUM_G);
    return m ? m.length : 0;
  }

  var CH = String.fromCharCode;
  var RE_BOM = new RegExp('^' + CH(0xfeff));
  var RE_LINE_SEPS = new RegExp('[' + CH(0x0b, 0x2028, 0x2029, 0x0c) + ']', 'g');
  var RE_NBSP = new RegExp(CH(0xa0), 'g');
  var RE_ZW = new RegExp('[' + CH(0x200b, 0x200c, 0x200d, 0x2060, 0xfeff) + ']', 'g');
  var ELL = CH(0x2026);
  var CLOSERS = '"\'' + CH(0x201d, 0x2019) + ')\\]';
  var RE_SENT_END = new RegExp('[.!?' + ELL + '][' + CLOSERS + ']*$');
  var RE_CLOSERS_TAIL = new RegExp('[' + CLOSERS + ']+$');
  var RE_SOFT_END = new RegExp('[,;:][' + CLOSERS + ']*$');
  var RE_PUNCT_END = new RegExp('[.!?' + ELL + ':;][' + CLOSERS + ']*$');

  function normalizeDocText(raw) {
    return String(raw)
      .replace(RE_BOM, '')
      .replace(/\r\n?/g, '\n')
      .replace(RE_LINE_SEPS, '\n')
      .replace(RE_NBSP, ' ')
      .replace(RE_ZW, '');
  }

  function spokenForm(w) {
    if (/^https?:\/\//i.test(w) || /^www\./i.test(w)) return 'link';
    if (!ALNUM_1.test(w)) return '';
    return w;
  }

  function isSentenceEnd(w) {
    if (!RE_SENT_END.test(w)) return false;
    var bare = w.replace(RE_CLOSERS_TAIL, '');
    if (ABBR.test(bare)) return false;
    if (INITIALS.test(bare) && bare.length <= 4) return false;
    return true;
  }

  function buildSegments(words) {
    var segs = [], start = 0, chars = 0;
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      chars += w.t.length + 1;
      var last = i === words.length - 1;
      var end = last || w.endsPara || isSentenceEnd(w.t) ||
        (chars > 380 && RE_SOFT_END.test(w.t)) || chars > 520;
      if (end) {
        segs.push({ w0: start, w1: i + 1 });
        for (var k = start; k <= i; k++) words[k].seg = segs.length - 1;
        start = i + 1;
        chars = 0;
      }
    }
    return segs;
  }

  function chunkText(words, w0, w1) {
    var out = [];
    for (var i = w0; i < w1; i++) {
      var w = words[i];
      if (!w.sp) continue;
      var s = w.sp;
      if (w.endsPara && !RE_PUNCT_END.test(s)) s += '.';
      out.push(s);
    }
    return out.join(' ');
  }

  function buildChunks(words, segs, opts) {
    opts = opts || {};
    var first = opts.first || 150, target = opts.target || 340, hard = opts.hard || 520;
    var chunks = [], cur = null;
    for (var s = 0; s < segs.length; s++) {
      var seg = segs[s], len = 0;
      for (var i = seg.w0; i < seg.w1; i++) len += words[i].t.length + 1;
      if (cur && (cur.chars >= (chunks.length === 0 ? first : target) || cur.chars + len > hard)) {
        chunks.push(cur);
        cur = null;
      }
      if (!cur) cur = { s0: s, s1: s + 1, w0: seg.w0, w1: seg.w1, chars: len };
      else { cur.s1 = s + 1; cur.w1 = seg.w1; cur.chars += len; }
    }
    if (cur) chunks.push(cur);
    chunks.forEach(function (c) { c.text = chunkText(words, c.w0, c.w1); });
    return chunks;
  }

  function buildModel(raw, opts) {
    var lines = normalizeDocText(raw).split('\n');
    var words = [], paras = [];
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li].trim();
      if (!line) continue;
      var parts = line.split(/\s+/);
      var w0 = words.length;
      for (var k = 0; k < parts.length; k++) {
        words.push({ t: parts[k], sp: spokenForm(parts[k]), p: paras.length, endsPara: k === parts.length - 1, seg: 0 });
      }
      paras.push({ w0: w0, w1: words.length });
    }
    var segs = buildSegments(words);
    var chunks = buildChunks(words, segs, opts);
    return { words: words, paras: paras, segs: segs, chunks: chunks };
  }

  /* Map server word timestamps onto display words.
     The server says numbers and symbols out loud ("600,000" becomes "six hundred thousand"), so its word
     list is not the same length as ours. Counting letters over the whole chunk lets every such difference
     push the highlight further off. Instead, words that read the same on both sides are used as anchors,
     and only the stretch between two anchors is spread by letter count, so an error never carries on past
     the next matching word. Returns [{s,e}] per word in [w0,w1), with s never going backwards. */
  var DIGIT_WEIGHT = 2.4;
  function norm(s) { return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); }
  function weight(s) {
    var m = String(s || '').match(ALNUM_G); if (!m) return 0;
    var w = 0; for (var k = 0; k < m.length; k++) w += /\p{N}/u.test(m[k]) ? DIGIT_WEIGHT : 1;
    return w;
  }
  function alignWords(words, w0, w1, timestamps, duration) {
    var n = w1 - w0, out = new Array(n), i, j;
    var D = [], dw = [];
    for (i = 0; i < n; i++) { var sp = words[w0 + i].sp; D.push(norm(sp)); dw.push(weight(sp)); }
    var T = [];
    (timestamps || []).forEach(function (t) {
      var nm = norm(t.word); if (!nm) return;
      T.push({ n: nm, w: weight(t.word), s: +t.start_time, e: +t.end_time });
    });
    var Cd = 0; for (i = 0; i < n; i++) Cd += dw[i];
    if (!T.length || !Cd) {
      var dur = duration || 0, tot = Cd || n, acc0 = 0;
      for (i = 0; i < n; i++) {
        var wgt = Cd ? dw[i] : 1;
        out[i] = { s: acc0 / tot * dur, e: (acc0 + wgt) / tot * dur };
        acc0 += wgt;
      }
      return out;
    }
    var endAll = T[T.length - 1].e;

    /* spread display words [a,b) over the time span [t0,t1] by their spoken weight */
    function spread(a, b, t0, t1) {
      var tw = 0, k; for (k = a; k < b; k++) tw += dw[k];
      var acc = 0;
      for (k = a; k < b; k++) {
        if (!dw[k]) { out[k] = { s: t0 + (tw ? acc / tw : 0) * (t1 - t0), e: 0 }; out[k].e = out[k].s; continue; }
        out[k] = { s: t0 + acc / tw * (t1 - t0), e: t0 + (acc + dw[k]) / tw * (t1 - t0) };
        acc += dw[k];
      }
    }
    /* next anchor: nearest pair of equal words, preferring pairs that are followed by another equal pair */
    function findAnchor(i0, j0) {
      var best = null, bestScore = 1e9, di, dj;
      for (di = 0; di <= 10 && i0 + di < n; di++) {
        if (!D[i0 + di]) continue;
        for (dj = 0; dj <= 24 && j0 + dj < T.length; dj++) {
          if (D[i0 + di] !== T[j0 + dj].n) continue;
          var nextOk = (i0 + di + 1 >= n || j0 + dj + 1 >= T.length) ? true : (function () {
            var q = i0 + di + 1; while (q < n && !D[q]) q++;
            return q >= n || D[q] === T[j0 + dj + 1].n;
          })();
          var score = di + dj + (nextOk ? 0 : 6);
          if (score < bestScore) { bestScore = score; best = { i: i0 + di, j: j0 + dj }; }
          break; // later tokens only give worse scores for this display word
        }
      }
      return best;
    }

    var i0 = 0, j0 = 0, lastEnd = 0;
    while (i0 < n) {
      while (i0 < n && !D[i0]) { out[i0] = { s: lastEnd, e: lastEnd }; i0++; }
      if (i0 >= n) break;
      if (j0 >= T.length) { for (; i0 < n; i0++) out[i0] = { s: lastEnd, e: lastEnd }; break; }
      if (D[i0] === T[j0].n) { // plain match
        out[i0] = { s: T[j0].s, e: T[j0].e }; lastEnd = T[j0].e; i0++; j0++; continue;
      }
      var an = findAnchor(i0 + 1 <= n ? i0 : i0, j0);
      var ai = n, aj = T.length;
      if (an && !(an.i === i0 && an.j === j0)) { ai = an.i; aj = an.j; }
      // words i0..ai-1 were read as tokens j0..aj-1
      var t0 = T[Math.min(j0, T.length - 1)].s, t1 = aj > j0 ? T[aj - 1].e : t0;
      if (aj === T.length && ai === n) t1 = Math.max(t1, endAll);
      if (aj === j0) { t1 = t0; } // nothing was said for these words
      spread(i0, ai, t0, t1);
      if (aj > j0) lastEnd = t1;
      i0 = ai; j0 = aj;
      if (!an) break;
    }
    // times must never go backwards (playback finds the word by binary search on the start time)
    var prev = 0;
    for (i = 0; i < n; i++) {
      if (!out[i]) out[i] = { s: prev, e: prev };
      if (out[i].s < prev) out[i].s = prev;
      if (out[i].e < out[i].s) out[i].e = out[i].s;
      prev = out[i].s;
    }
    return out;
  }

  var api = { alnumLen: alnumLen, normalizeDocText: normalizeDocText, buildModel: buildModel, alignWords: alignWords, isSentenceEnd: isSentenceEnd };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.KR = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
