// Natural-language search queries. Divides what a person remembers about a
// session ("i was working on the billing page sometime last week, late at
// night") into:
//   - when: a date range ("last week", "3 days ago", "on tuesday", "in march",
//     "yesterday"), and possibly days of the week ("on a weekend");
//   - time of day: a range of local hours ("late at night", "in the
//     morning", "around 3pm", "after work");
//   - the topic: the remaining text, without filler words ("i was working
//     on", "find the session where", "sometime", "it was").
// It uses only rules and takes microseconds. The topic goes to the embedding
// model and the word index. The times are filters that are not strict.
//
// parseQuery(text, { now }) -> {
//   topic,                         // '' when only a time was given
//   date: { start, end, label } | null,      // ms since epoch, end exclusive
//   hours: { from, to, label } | null,       // local hours 0-24, may wrap (22 -> 4)
//   days: { set: [0..6], label } | null,     // local days of week (0 = Sunday)
//   labels: [...]                  // what was understood, for the UI
// }
const DAY = 24 * 3600 * 1000;

const NUM_WORDS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, couple: 2, 'a couple': 2, 'a couple of': 2, 'couple of': 2, few: 3, 'a few': 3, several: 4,
};
const NUM = '(\\d+|a couple of|a couple|couple of|a few|few|several|an|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const num = (s) => (/^\d+$/.test(s) ? Number(s) : NUM_WORDS[s] || 1);

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_RE = '(sun|mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?';
const weekdayIndex = (s) => ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(s.slice(0, 3));
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?';
const monthIndex = (s) => ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(s.slice(0, 3));

// Local-time calendar helpers.
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
// Weeks start on Monday.
const startOfWeek = (t) => { const s = startOfDay(t); const dow = (new Date(s).getDay() + 6) % 7; return addDays(s, -dow); };
const startOfMonth = (t) => { const d = new Date(startOfDay(t)); d.setDate(1); return d.getTime(); };
const addMonths = (t, n) => { const d = new Date(t); d.setMonth(d.getMonth() + n); return d.getTime(); };
const startOfYear = (y) => new Date(y, 0, 1).getTime();

// "early", "mid" and "late" make a range shorter: its first, middle or last part.
function part(range, which) {
  if (!which) return range;
  const len = range.end - range.start;
  if (which === 'early' || which === 'beginning of' || which === 'start of') return { start: range.start, end: range.start + len * 0.45 };
  if (which === 'late' || which === 'end of') return { start: range.start + len * 0.55, end: range.end };
  return { start: range.start + len * 0.25, end: range.start + len * 0.75 }; // mid
}

// Time-of-day phrases, most specific first. Hours are local, [from, to).
const HOURS = [
  [/\b(?:in the )?(?:wee|small) hours(?: of the morning)?\b/, 0, 5, 'small hours'],
  [/\b(?:in the )?middle of the night\b/, 23, 5, 'middle of the night'],
  [/\b(?:really |very |super )?late (?:at|in the) night\b|\blate[- ]night\b|\blate (?:in the )?evening\b|\blate\b(?= *$)/, 22, 4, 'late at night'],
  [/\b(?:after|past|around|about|near|close to) midnight\b|\bmidnight\b/, 23, 3, 'around midnight'],
  [/\bovernight\b|\ball[- ]nighter\b|\bthrough the night\b/, 22, 6, 'overnight'],
  [/\bbefore (?:dawn|sunrise)\b|\bdawn\b|\bsunrise\b|\bfirst thing(?: in the morning)?\b|\bearly (?:in the )?morning\b/, 4, 9, 'early morning'],
  [/\blate (?:in the )?morning\b/, 9, 12, 'late morning'],
  [/\b(?:in the |this |that |one |a )?mornings?\b/, 5, 12, 'morning'],
  [/\b(?:at |around |over |during )?(?:lunch(?:time| break)?|noon|midday)\b/, 11.5, 14, 'around noon'],
  [/\bearly (?:in the )?afternoon\b/, 12, 15, 'early afternoon'],
  [/\blate (?:in the )?afternoon\b/, 15, 18, 'late afternoon'],
  [/\b(?:in the |this |that |one |an )?afternoons?\b/, 12, 17.5, 'afternoon'],
  [/\b(?:during |in )?(?:work|office|business) hours\b|\bduring (?:the )?work ?day\b|\bat work\b/, 9, 18, 'work hours'],
  [/\bafter (?:work|hours|dinner)\b/, 18, 24, 'after work'],
  [/\bearly (?:in the )?evening\b|\b(?:around |at )?dinner(?:time)?\b/, 17, 20, 'early evening'],
  [/\b(?:in the |this |that |one |an )?evenings?\b/, 17, 22, 'evening'],
  [/\b(?:at |in the |during the )?night(?:time|s)?\b/, 20, 4, 'at night'],
];

const FILLER = [
  /^\s*(?:can you |could you |please |help me )*(?:find|search for|show me|look for|look up|get|locate|pull up|dig up)(?: me)?\b/g,
  /\bwhat (?:did|was|were|have) (?:i|we) (?:been )?(?:do|doing|done|work on|working on)\b/g,
  /\b(?:the |a |that |some )?(?:claude )?(?:session|sessions|conversation|conversations|chat|chats|transcript|transcripts|thread|one)\b(?: (?:where|in which|when|that|about|on|with|i))?/g,
  /\bi (?:think|guess|believe|remember|recall)\b|\bi'?m (?:pretty )?sure\b|\bif i remember(?: correctly)?\b|\biirc\b/g,
  /\b(?:i|we) (?:was|were|am|are|had been|have been|'ve been|'m|'re)? ?(?:working|worked|work|working|hacking|coding|building|fixing|debugging|looking|playing|messing|fiddling|dealing|chatting|talking|asking)(?: on| at| with| around| about| into| through)?\b/g,
  /\b(?:i|we) (?:built|fixed|debugged|asked|talked|wrote|did|made|tried|started|added|implemented|changed|refactored)\b/g,
  /\b(?:claude|it|that|this) (?:was|were|is)\b/g,
  /\b(?:something|stuff|things?) (?:about|around|with|on|like|related to)\b/g,
  /\b(?:some ?time|at some point|maybe|perhaps|probably|roughly|approximately|around|about|kind of|sort of|ish)\b/g,
  /\b(?:i|we|my|me|our)\b/g,
];

// Words that are not part of a topic, for the word index.
const STOPWORDS = new Set(('a an the and or but if then else of to in on at by for with from into onto about as is are was were be been being ' +
  'do does did done have has had having it its this that these those there here what which who whom whose when where why how ' +
  'i me my mine we us our you your he she they them their his her not no so too very just also some any all each ' +
  'can could would should will shall may might must than up down out over under again once more most other such only own same ' +
  'feature stuff thing things something session sessions chat conversation work working worked claude').split(' '));

function parseQuery(text, { now = Date.now() } = {}) {
  let s = ` ${String(text || '').toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ')} `;
  const labels = [];
  let date = null;
  let hours = null;
  let days = null;
  const today = startOfDay(now);

  // Replaces the first match of re in s with a space and returns the match.
  const take = (re) => {
    const m = s.match(re);
    if (!m) return null;
    s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length);
    return m;
  };
  const setDate = (start, end, label) => {
    if (date) return;
    date = { start, end: Math.min(end, Math.max(now, start + 1)), label };
    labels.push(label);
  };
  const setHours = (from, to, label) => {
    if (hours) return;
    hours = { from, to, label };
    labels.push(label);
  };

  // --- day + part of day in one word ---
  let m;
  if ((m = take(/\blast night\b/))) {
    setDate(addDays(today, -1), today + DAY, 'last night');
    setHours(18, 5, 'at night');
  } else if ((m = take(/\btonight\b|\bthis evening\b/))) {
    setDate(today, today + DAY, 'today');
    setHours(17, 4, 'tonight');
  } else if ((m = take(/\bthis (morning|afternoon)\b/))) {
    setDate(today, today + DAY, 'today');
    // The part of day is read below, from the word that stays in the text.
    s += ` ${m[1]} `;
  }

  // --- clock times: "around 3pm", "at 11 pm", "2am", "23:30" ---
  if ((m = take(/\b(?:at|around|about|near|after|before|by)? ?(\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m\.|p\.m\.)(?=\W)/))) {
    let h = Number(m[1]) % 12 + (/^p/.test(m[3]) ? 12 : 0) + (m[2] ? Number(m[2]) / 60 : 0);
    const label = `around ${m[1]}${m[2] ? ':' + m[2] : ''}${/^p/.test(m[3]) ? 'pm' : 'am'}`;
    setHours((h + 22.5) % 24, (h + 1.5) % 24, label);
  } else if ((m = take(/\b(?:at|around|about) ([01]?\d|2[0-3]):([0-5]\d)\b/))) {
    const h = Number(m[1]) + Number(m[2]) / 60;
    setHours((h + 22.5) % 24, (h + 1.5) % 24, `around ${m[1]}:${m[2]}`);
  }

  // --- named parts of the day ---
  for (const [re, from, to, label] of HOURS) {
    if (hours) break;
    if (take(re)) setHours(from, to, label);
  }

  // --- explicit dates: 2026-11-30, 11/30 ---
  if ((m = take(/\b(?:on )?(\d{4})-(\d{1,2})-(\d{1,2})\b/))) {
    const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    setDate(t, t + DAY, new Date(t).toDateString());
  }

  // --- "3 days ago", "a couple of weeks ago", "a month ago" ---
  if (!date && (m = take(new RegExp(`\\b${NUM} (day|week|month|year)s? (?:ago|back|before)\\b`)))) {
    const n = num(m[1]);
    const unit = m[2];
    const fuzzy = /few|couple|several/.test(m[1]);
    if (unit === 'day') {
      const c = addDays(today, -n);
      const slack = fuzzy ? 2 : n >= 3 ? 1 : 0;
      setDate(addDays(c, -slack), addDays(c, 1 + slack), `${m[0].trim()}`);
    } else if (unit === 'week') {
      const c = addDays(today, -7 * n);
      setDate(addDays(c, -4 - (fuzzy ? 4 : 0)), addDays(c, 4 + (fuzzy ? 4 : 0)), `${m[0].trim()}`);
    } else if (unit === 'month') {
      const c = addMonths(today, -n);
      setDate(addDays(c, -15), addDays(c, 16), `${m[0].trim()}`);
    } else {
      const y = new Date(now).getFullYear() - n;
      setDate(startOfYear(y), startOfYear(y + 1), `${m[0].trim()}`);
    }
  }

  // --- "in the last 3 days", "past couple of weeks", "over the last month" ---
  if (!date && (m = take(new RegExp(`\\b(?:in |over |during |within )?(?:the )?(?:last|past|previous) ${NUM}? ?(day|week|month|year)s\\b`)))) {
    const n = m[1] ? num(m[1]) : 2;
    const unit = m[2];
    const start = unit === 'day' ? addDays(today, -n + 1) : unit === 'week' ? addDays(today, -7 * n) : unit === 'month' ? addMonths(today, -n) : addMonths(today, -12 * n);
    setDate(start, now + 1, m[0].trim().replace(/^(in|over|during|within) /, ''));
  }

  // --- the day before yesterday, yesterday, today ---
  if (!date && take(/\b(?:the )?day before yesterday\b/)) setDate(addDays(today, -2), addDays(today, -1), 'day before yesterday');
  if (!date && take(/\byesterday\b/)) setDate(addDays(today, -1), today, 'yesterday');
  if (!date && take(/\b(?:earlier )?today\b|\bthis (?:morning|afternoon)\b/)) setDate(today, today + DAY, 'today');

  // --- weeks ---
  const PART = '(?:(early|mid|late|beginning of|start of|end of)[- ](?:in )?(?:the )?)?';
  if (!date && (m = take(new RegExp(`\\b${PART}(?:the )?week before last\\b`)))) {
    const s0 = addDays(startOfWeek(now), -14);
    const r = part({ start: s0, end: addDays(s0, 7) }, m[1]);
    setDate(r.start, r.end, 'the week before last');
  }
  if (!date && (m = take(new RegExp(`\\b${PART}(last|this|previous|past) week(?:end)?\\b`)))) {
    const weekend = /weekend$/.test(m[0]);
    const thisWeek = m[2] === 'this';
    const s0 = thisWeek ? startOfWeek(now) : addDays(startOfWeek(now), -7);
    if (weekend) {
      setDate(addDays(s0, 5), addDays(s0, 7), `${m[2] === 'this' ? 'this' : 'last'} weekend`);
    } else {
      const r = part({ start: s0, end: addDays(s0, 7) }, m[1]);
      setDate(r.start, r.end, m[0].trim());
    }
  }
  if (!date && (m = take(/\bearlier this week\b/))) setDate(startOfWeek(now), today, 'earlier this week');

  // --- months and years ---
  if (!date && (m = take(new RegExp(`\\b${PART}(last|this|previous|past) (month|year)\\b`)))) {
    let r;
    if (m[3] === 'month') {
      const s0 = m[2] === 'this' ? startOfMonth(now) : addMonths(startOfMonth(now), -1);
      r = { start: s0, end: addMonths(s0, 1) };
    } else {
      const y = new Date(now).getFullYear() - (m[2] === 'this' ? 0 : 1);
      r = { start: startOfYear(y), end: startOfYear(y + 1) };
    }
    r = part(r, m[1]);
    setDate(r.start, r.end, m[0].trim());
  }
  if (!date && (m = take(/\bearlier this month\b/))) setDate(startOfMonth(now), today, 'earlier this month');

  // "march 5", "5th of march", "dec 3rd"
  if (!date && (m = take(new RegExp(`\\b(?:on )?${MONTH_RE}\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b|\\b(?:on )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH_RE}\\b`)))) {
    const mi = monthIndex(m[1] || m[4]);
    const day = Number(m[2] || m[3]);
    let y = new Date(now).getFullYear();
    let t = new Date(y, mi, day).getTime();
    if (t > now) t = new Date(--y, mi, day).getTime();
    setDate(t, t + DAY, `${MONTHS[mi].slice(0, 3)} ${day}`);
  }
  // "in march", "early november", "back in may", "during october"
  if (!date && (m = take(new RegExp(`\\b(?:(?:back |sometime |some time )?(?:in|during) |(early|mid|late) |(?:the )?(?:beginning|start|end) of )(?:the month of )?${MONTH_RE}\\b`)))) {
    const mi = monthIndex(m[2]);
    let y = new Date(now).getFullYear();
    if (new Date(y, mi, 1).getTime() > now) y--;
    const which = m[1] || (/beginning|start/.test(m[0]) ? 'early' : /end of/.test(m[0]) ? 'late' : null);
    const r = part({ start: new Date(y, mi, 1).getTime(), end: new Date(y, mi + 1, 1).getTime() }, which);
    setDate(r.start, r.end, `${which ? which + ' ' : ''}${MONTHS[mi]}`);
  }

  // --- weekdays: "on tuesday", "last friday", "this monday" (always the past) ---
  if (!date && (m = take(new RegExp(`\\b(?:(last|this|past|previous|on) )?${WEEKDAY_RE}\\b(?! (?:to|through)\\b)`)))) {
    const want = weekdayIndex(m[2]);
    const todayDow = new Date(now).getDay();
    let back = (todayDow - want + 7) % 7;
    if (m[1] === 'last' && back === 0) back = 7;
    const t = addDays(today, -back);
    setDate(t, addDays(t, 1), `${m[1] === 'last' ? 'last ' : ''}${WEEKDAYS[want]}`);
  }

  // --- weekends / weekdays without a specific week ---
  if ((m = take(/\b(?:on |over |during )?(?:a |the |one )?weekends?\b/))) {
    days = { set: [0, 6], label: 'on a weekend' };
    labels.push(days.label);
  } else if ((m = take(/\b(?:on |during )?(?:a |the )?week ?days?\b/))) {
    days = { set: [1, 2, 3, 4, 5], label: 'on a weekday' };
    labels.push(days.label);
  }

  // --- vague ---
  if (!date && take(/\b(?:the other day|a few days back)\b/)) setDate(addDays(today, -7), addDays(today, -1), 'the other day');
  if (!date && take(/\b(?:recently|lately|just now|the last few days)\b/)) setDate(addDays(today, -14), now + 1, 'recently');
  if (!date && take(/\b(?:a (?:long )?while (?:ago|back)|ages ago|long ago|a long time ago)\b/)) setDate(0, addDays(today, -21), 'a while ago');

  // --- the topic: what is left, without filler ---
  for (const re of FILLER) s = s.replace(re, ' ');
  const topic = s
    .replace(/\b(?:on|in|at|during|from|of|around|for|and|but|when|while|which|was|were|is|the|a|an|it|that|this|to|with)\b(?=\W*$)/g, ' ')
    .replace(/^\W*(?:(?:on|in|at|during|from|of|around|for|and|but|when|while|which|was|were|is|the|a|an|it|that|this|to|with)\b\W*)+/, ' ')
    .replace(/[,.;:!?]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Remove words that are left at the end after removals ("feature on" -> "feature").
  const clean = topic.replace(/(?:\s+\b(?:on|in|at|during|from|of|around|for|and|but|when|while|was|were|is|the|a|an|it|that|this|to|with)\b)+$/, '').trim();
  return { topic: clean, date, hours, days, labels };
}

// Topic words for the word index: lowercase, without stopwords.
function topicTerms(topic) {
  return [...new Set((topic.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).filter((w) => w.length > 1 && !STOPWORDS.has(w)))];
}

// How well a timestamp (ms) agrees with the parsed times, from 0 to 1: 1 in
// all ranges, and less as the distance outside increases (people do not
// remember times exactly).
function hourWeight(t, hours) {
  if (!hours) return 1;
  const d = new Date(t);
  const h = d.getHours() + d.getMinutes() / 60;
  const { from, to } = hours;
  const inside = from <= to ? h >= from && h < to : h >= from || h < to;
  if (inside) return 1;
  const dist = Math.min(((from - h) + 24) % 24, ((h - to) + 24) % 24);
  return dist <= 1 ? 0.6 : dist <= 2 ? 0.25 : 0;
}

function dateWeight(t, date) {
  if (!date) return 1;
  if (t >= date.start && t < date.end) return 1;
  const span = Math.max(DAY, date.end - date.start);
  const dist = t < date.start ? date.start - t : t - date.end;
  // At half a span (at least one day) outside, the score is about 0.37.
  return Math.exp(-dist / Math.max(DAY, span * 0.5));
}

function dayWeight(t, days) {
  if (!days) return 1;
  return days.set.includes(new Date(t).getDay()) ? 1 : 0.1;
}

// How well the activity of a session (timestamps, ms) agrees with the parsed
// times, from 0 to 1. A session agrees when a good part of its activity
// agrees, or a short period of high activity agrees. For example, "it was
// late at night" is true for a session that continued into the night.
function timeFit(times, q) {
  if (!q.date && !q.hours && !q.days) return 1;
  if (!times || !times.length) return 0.2;
  let sum = 0;
  let max = 0;
  for (const t of times) {
    const w = dateWeight(t, q.date) * hourWeight(t, q.hours) * dayWeight(t, q.days);
    sum += w;
    if (w > max) max = w;
  }
  const mean = sum / times.length;
  return 0.5 * max + 0.5 * Math.sqrt(mean);
}

module.exports = { parseQuery, topicTerms, timeFit, hourWeight, dateWeight, STOPWORDS };
