import { generateText, Output } from 'ai';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

const SB_URL = 'https://bogtvtvtrjkdngqnsweb.supabase.co';
const SB_KEY = 'sb_publishable_grp1RZvzAlox3kOCLNmtqw_kA1mfQhi';
const MODEL = process.env.AI_GATEWAY_MODEL || 'anthropic/claude-sonnet-5.5';
const TZ = 'Asia/Almaty';
const OPEN = 8 * 60, CLOSE = 20 * 60, STEP = 30, DAYS = 7;
const ADDRESS = 'ул. Бокейхана, 11а';

const schema = z.object({
  reply: z.string().describe('Готовый ответ клиенту, который администратор отправит в Instagram или WhatsApp'),
  intent: z.enum(['запись', 'цена', 'вопрос о процедуре', 'вопрос о здоровье', 'перенос или отмена', 'другое']),
  service_id: z.string().nullable().describe('id услуги из прайса, о которой идёт речь, или null'),
  slot_date: z.string().nullable().describe('YYYY-MM-DD, если клиент выбрал или согласен на конкретное время, иначе null'),
  slot_time: z.string().nullable().describe('HH:MM для slot_date, иначе null'),
  handoff: z.boolean().describe('true, если ответ должен проверить специалист: вопросы о здоровье, противопоказаниях, жалобы, скидки, всё, чего нет в данных'),
  note: z.string().describe('Короткая подсказка администратору: что сделать дальше'),
});

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const pad = n => String(n).padStart(2, '0');
const hm = m => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
const mins = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };

function localNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function dayName(ymd) {
  return new Date(ymd + 'T12:00:00Z').toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

// Free windows per specialist per day, as "HH:MM–HH:MM" ranges.
function freeWindows(staff, appts, now) {
  const out = [];
  for (let i = 0; i < DAYS; i++) {
    const date = addDays(now.date, i);
    for (const s of staff) {
      let start = OPEN;
      if (i === 0) start = Math.max(OPEN, Math.ceil((now.min + 30) / STEP) * STEP);
      const busy = appts
        .filter(a => a.date === date && a.staff === s.id && a.status !== 'Отменён')
        .map(a => [mins(a.time), mins(a.time) + (Number(a.dur) || 60)])
        .sort((a, b) => a[0] - b[0]);
      const free = [];
      let cur = start;
      for (const [b, e] of busy) { if (b > cur) free.push([cur, Math.min(b, CLOSE)]); cur = Math.max(cur, e); }
      if (cur < CLOSE) free.push([cur, CLOSE]);
      const w = free.filter(([b, e]) => e - b >= 5).map(([b, e]) => `${hm(b)}–${hm(e)}`);
      out.push(`${date} (${dayName(date)}), ${s.name}: ${w.length ? w.join(', ') : 'нет свободного времени'}`);
    }
  }
  return out.join('\n');
}

function instructions({ services, staff, windows, now, client, visits }) {
  const price = services.map(s =>
    `- id=${s.id}: ${s.name} — ${Number(s.price) > 0 ? Number(s.price).toLocaleString('ru-RU') + ' ₸' : 'цену уточняет специалист'}, длится ${s.dur} мин${s.note ? '. ' + s.note : ''}`).join('\n');
  const who = client
    ? `Клиент из базы: ${client.name}; этап: ${client.stage}; противопоказания/ограничения по карточке: ${client.contra || 'не указаны'}; заметки: ${client.note || 'нет'}.\nВизиты: ${visits || 'не было'}`
    : 'Клиента нет в базе (новое обращение).';
  return `Ты администратор кабинета Revita Clinic. Пишешь ответы клиентам, которые администратор отправит в Instagram или WhatsApp от имени клиники.

О клинике:
- Адрес: ${ADDRESS}. Работаем ежедневно с 8:00 до 20:00.
- Специалист: ${staff.map(s => s.name + (s.role ? ' (' + s.role + ')' : '')).join(', ')}.
- Сейчас: ${now.date}, ${hm(now.min)} (время Казахстана).

Прайс (единственный источник цен и составов):
${price}

Свободное время на ближайшие ${DAYS} дней (окна, в которые можно начать процедуру, если она целиком помещается в окно):
${windows}

${who}

Как отвечать:
1. Пиши на языке клиента (русский или казахский), на «вы», тепло и коротко: 2–5 предложений, без длинных списков. Без смайликов, кроме одного в приветствии при желании.
2. Цены, длительность и состав бери только из прайса. Если состава в прайсе нет, скажи, что специалист подробно расскажет о составе на консультации. Ничего не придумывай: ни скидок, ни акций, ни составов, ни сроков курса.
3. Ты не врач. Не давай медицинских советов, не ставь диагнозов, не советуй лекарства и дозировки. Не обещай результат лечения: не пиши «похудеете», «выведет шлаки и токсины», «очистит кровь», «вылечит». Можно описывать, что входит в процедуру и как она проходит.
4. Перед гидроколонотерапией, зондированием и капельницами нужно уточнить противопоказания у специалиста. Если клиент упоминает беременность, хронические болезни, операции, давление, кровотечения, приём лекарств или плохое самочувствие, предложи сначала консультацию специалиста и поставь handoff=true.
5. Если клиент описывает острое состояние (сильная боль, кровотечение, высокая температура, обморок), не записывай на процедуру: посоветуй срочно обратиться к врачу или вызвать скорую по номеру 103.
6. Цель — записать клиента. Когда клиент интересуется, предложи 2–3 конкретных времени из свободных окон, учитывая длительность услуги. Если у клиента нет в базе имени или телефона, вежливо попроси их для записи.
7. Если клиент согласился на конкретное время, подтверди запись в ответе и заполни service_id, slot_date и slot_time. Иначе оставь их null.
8. В note напиши администратору одну короткую подсказку, что сделать дальше.`;
}

export async function POST(request) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Войдите в CRM' }, 401);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Неверный запрос' }, 400); }
  const history = Array.isArray(body.history) ? body.history.slice(-20) : [];
  const message = String(body.message || '').trim().slice(0, 4000);
  if (!message) return json({ error: 'Вставьте сообщение клиента' }, 400);

  const sb = createClient(SB_URL, SB_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: u, error: ue } = await sb.auth.getUser(token);
  if (ue || !u?.user) return json({ error: 'Сессия устарела, войдите снова' }, 401);

  const now = localNow();
  const [sv, st, ap] = await Promise.all([
    sb.from('services').select('*').order('name'),
    sb.from('staff').select('*'),
    sb.from('appts').select('date,time,dur,staff,status').gte('date', now.date).lte('date', addDays(now.date, DAYS)),
  ]);
  if (sv.error || st.error || ap.error) return json({ error: 'Не удалось прочитать данные CRM' }, 500);
  if (!st.data.length) return json({ error: 'Нет доступа к данным CRM' }, 403);

  let client = null, visits = '';
  if (body.clientId) {
    const { data: c } = await sb.from('clients').select('*').eq('id', String(body.clientId)).maybeSingle();
    client = c;
    if (c) {
      const { data: hv } = await sb.from('appts').select('date,time,sid,status').eq('cid', c.id).order('date', { ascending: false }).limit(10);
      visits = (hv || []).map(v => `${v.date} ${v.time} ${sv.data.find(s => s.id === v.sid)?.name || ''} (${v.status})`).join('; ');
    }
  }

  const messages = [];
  for (const m of history) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m && m.content || '').slice(0, 4000);
    if (content) messages.push({ role, content });
  }
  messages.push({ role: 'user', content: message });
  if (messages[0].role !== 'user') messages.shift();

  try {
    const { output } = await generateText({
      model: MODEL,
      instructions: instructions({ services: sv.data, staff: st.data, windows: freeWindows(st.data, ap.data, now), now, client, visits }),
      messages,
      output: Output.object({ schema }),
      maxOutputTokens: 1200,
      providerOptions: { gateway: { tags: ['clinica-consultant'] } },
    });
    if (output.service_id && !sv.data.some(s => s.id === output.service_id)) output.service_id = null;
    return json(output);
  } catch (e) {
    console.error('consult failed', e);
    const msg = String(e && e.message || e);
    if (/credit card|customer_verification/i.test(msg)) return json({ error: 'ИИ ещё не включён: владельцу нужно один раз добавить банковскую карту в Vercel (раздел AI Gateway). После этого заработает бесплатный лимит.' }, 402);
    if (/credit|budget|quota|402/i.test(msg)) return json({ error: 'Закончились средства ИИ в Vercel AI Gateway. Пополните баланс в Vercel.' }, 402);
    return json({ error: 'ИИ временно недоступен, попробуйте ещё раз через минуту' }, 502);
  }
}
