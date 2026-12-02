// Manual Notion data refresh trigger (2026-12-02).
import fs from 'node:fs/promises';

const token = process.env.NOTION_TOKEN;
const washId = process.env.NOTION_WASH_DB_ID;
const payrollId = process.env.NOTION_PAYROLL_DB_ID;
const dailyPayId = process.env.NOTION_DAILY_PAY_DB_ID;
if (!token || !washId || !payrollId || !dailyPayId) throw Error('Missing Notion integration configuration');

async function getRows(id) {
  const results = [];
  let cursor;
  do {
    const response = await fetch(`https://api.notion.com/v1/databases/${id}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) })
    });
    if (!response.ok) throw Error(`Notion query failed (HTTP ${response.status})`);
    const data = await response.json();
    results.push(...data.results);
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return results;
}

const [wash, payroll, dailyPay] = await Promise.all([getRows(washId), getRows(payrollId), getRows(dailyPayId)]);
const completed = wash.filter(row =>
  (row.properties['세차 상태']?.select?.name || row.properties['세차 상태']?.status?.name) === '완료'
);
// Use the daily payout ledger as the single source for earnings across KPI and charts.
// Parking is an expense reimbursement, not earnings. Estimated incentives are only
// added when they are not already included in the daily payout total.
const amount = (p, key) => Number(p[key]?.number ?? p[key]?.formula?.number) || 0;
// Match Notion's "총 지급액(원)" formula: sum each payout component exactly once.
// Parking reimbursements belong in the displayed total, but are not work income.
const payoutComponents = [
  '세차 진행 보수(원)', '부가서비스 보수(원)', '단지 이동 수당(원)',
  '본사 재량 추가 수당(원)', '예상 별점 인센티브(원)', '주차비 정산(원)'
];
function dailyWorkIncome(p) {
  const total = payoutComponents.reduce((sum, key) => sum + amount(p, key), 0);
  const parking = amount(p, '주차비 정산(원)');
  const incentive = amount(p, '예상 별점 인센티브(원)');
  return { income: total - parking, incentive };
}
// Practical cleaning-size groups, independent of legal vehicle class.
// Match model names only in memory. Never export model names or registration numbers.
const classes = ['경차', '소형·준중형', '중형', '대형', '소형·준중형 SUV', '중형·대형 SUV'];
const types = ['내부만', '외부만', '내부+외부'];
const modelGroups = [
  ['경차', ['모닝', '기아 레이', 'KIA RAY', '캐스퍼', '스파크', '마티즈']],
  ['소형·준중형 SUV', ['티볼리', '투싼', '코나', '셀토스', '스포티지', '니로', '트랙스', '트레일블레이저', 'XM3', 'QM3', '베뉴', 'XC40', '렉서스 NX', 'NX350', 'NX300', 'GLA', 'GLB', 'Q3']],
  ['중형·대형 SUV', ['팰리세이드', '쏘렌토', '싼타페', 'XC60', 'XC90', 'BMW X4', 'BMW X5', 'BMW X6', '벤츠 GLE', '벤츠 GLS', 'EQS SUV', '모델 Y', '모델 X', '폴스타 4', '레인지로버', 'G-클래스', 'EV9', 'GV70', 'GV80', '카이엔', '마칸']],
  ['소형·준중형', ['아반떼', 'K3', '엑센트', '베르나', '아이오닉 5', '아이오닉 6', '골프', 'A3']],
  ['대형', ['K8', 'K9', '그랜저', 'G80', 'G90', 'BMW 5시리즈', 'BMW 7시리즈', '벤츠 E-클래스', '벤츠 S-클래스', 'E클래스', 'S클래스']],
  ['중형', ['K5', '쏘나타', '모델 3', '머스탱', 'SM6', '말리부', 'BMW 3시리즈', '벤츠 C-클래스', 'A4']]
];
function cleaningSize(p) {
  const model = (p['차량종류']?.select?.name || '').toUpperCase();
  for (const [cls, names] of modelGroups) {
    if (names.some(name => model.includes(name.toUpperCase()))) return cls;
  }
  const oldClass = p['차급']?.select?.name;
  if (oldClass === '경차') return '경차';
  if (oldClass === '소형') return '소형·준중형';
  if (oldClass === '중형' || oldClass === '대형') return oldClass;
  // SUV with an unknown model is excluded until its size can be identified.
  return null;
}
const grouped = new Map();
for (const row of completed) {
  const p = row.properties;
  const cls = cleaningSize(p);
  const inside = p['내부 세차']?.checkbox === true;
  const outside = p['외부 세차']?.checkbox === true;
  const type = inside && outside ? '내부+외부' : inside ? '내부만' : outside ? '외부만' : null;
  const duration = p['작업 시간(분)']?.number;
  if (!type || !Number.isFinite(duration) || duration <= 0 || !cls) continue;
  const key = cls + '/' + type;
  const current = grouped.get(key) ?? { total: 0, count: 0 };
  current.total += duration;
  current.count++;
  grouped.set(key, current);
}
const byCarClass = classes.map(cls => ({
  class: cls,
  ...Object.fromEntries(types.map(type => {
    const value = grouped.get(cls + '/' + type);
    return [type, value ? { average: Math.round(value.total / value.count * 10) / 10, count: value.count } : null];
  }))
})).filter(row => types.some(type => row[type] !== null));
// Align both metrics to the actual 14-day payroll cycle, anchored on 2026-10-25.
// Use date-only strings and UTC arithmetic so the workflow timezone cannot shift dates.
const DAY_MS = 86400000;
const ANCHOR_MS = Date.UTC(2026, 9, 25);
const buckets = new Map();
const plainDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? value : null;
function periodFor(dateString) {
  const date = plainDate(dateString);
  if (!date) return null;
  const day = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(day)) return null;
  const index = Math.floor((day - ANCHOR_MS) / (14 * DAY_MS));
  const startMs = ANCHOR_MS + index * 14 * DAY_MS;
  const endMs = startMs + 13 * DAY_MS;
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  return { key: iso(startMs), end: iso(endMs) };
}
function bucketFor(period) {
  if (!period) return null;
  if (!buckets.has(period.key)) buckets.set(period.key, { start: period.key, end: period.end, income: 0, cars: 0, incentive: 0, parkingReimbursement: 0 });
  return buckets.get(period.key);
}
for (const row of dailyPay) {
  const p = row.properties;
  const bucket = bucketFor(periodFor(p['업무일']?.date?.start?.slice(0, 10)));
  if (!bucket) continue;
  const earned = dailyWorkIncome(p);
  const parking = amount(p, '주차비 정산(원)');
  bucket.income += earned.income + parking; // Chart includes parking reimbursements; KPIs remain unchanged.
  bucket.incentive += earned.incentive;
  bucket.parkingReimbursement += parking;
}
for (const row of completed) {
  const bucket = bucketFor(periodFor(row.properties['작업일']?.date?.start?.slice(0, 10)));
  if (bucket) bucket.cars++;
}
const byPayPeriod = [...buckets.values()].sort((a, b) => a.start.localeCompare(b.start));

const movementId = process.env.NOTION_MOVEMENT_DB_ID;
let movements = [];
try {
  if (movementId) {
    const items = await getRows(movementId);
    movements = items.map(row => {
      const p = row.properties;
      const date = p['업무일']?.date?.start?.slice(0,10);
      const km = p['총 이동거리']?.number;
      const efficiency = p['적용 연비']?.number;
      const fuelPrice = p['휘발유 단가']?.number;
      return {date,km,efficiency,fuelPrice};
    }).filter(r=>r.date && Number.isFinite(r.km));
  }
} catch(e) {
  console.warn('Movement database unavailable, retaining verified movement snapshot:', e.message);
}
if (!movements.length) {
  const snapshot = JSON.parse(await fs.readFile('movement.json','utf8'));
  movements = snapshot.rows;
}
const monthKey = iso => /^\d{4}-\d{2}-\d{2}$/.test(iso ?? '') ? iso.slice(0,7) : null;
function makeStats(washes, pays, dailies, moves) {
  const finished = washes.filter(row => (row.properties['세차 상태']?.select?.name || row.properties['세차 상태']?.status?.name) === '완료');
  const valid = finished.filter(row => Number.isFinite(row.properties['작업 시간(분)']?.number) && row.properties['작업 시간(분)'].number > 0);
  const totalMinutes = valid.reduce((n,row)=>n+row.properties['작업 시간(분)'].number,0);
  const paid = pays.reduce((n,row)=>n+amount(row.properties, '실제 입금액(원)'),0);
  const income = dailies.reduce((n,row)=>n+dailyWorkIncome(row.properties).income,0);
  const km = moves.reduce((n,r)=>n+(Number(r.km)||0),0);
  const fuel = moves.reduce((n,r)=>n+(r.efficiency>0 ? (Number(r.km)||0)/r.efficiency*(Number(r.fuelPrice)||0) : 0),0);
  const estimatedTax = Math.round(income * 0.033);
  const travelMinutes = km / 25 * 60; // Estimated driving time at 25 km/h; waiting time excluded.
  return {
    count:finished.length, deposit:Math.round(paid),
    averageMinutes:valid.length?Math.round(totalMinutes/valid.length*10)/10:0,
    hourly:totalMinutes?Math.round(income*60/totalMinutes):0,
    travelHourly:totalMinutes+travelMinutes?Math.round(income*60/(totalMinutes+travelMinutes)):0,
    km:Math.round(km*10)/10, fuel:Math.round(fuel), income:Math.round(income),
    estimatedTax, afterTaxIncome:Math.round(income-estimatedTax),
    netProfit:Math.round(income-estimatedTax-fuel),
    afterFuel:Math.round(income-estimatedTax-fuel), hasWorkIncome:dailies.length>0
  };
}
const allStats = makeStats(wash,payroll,dailyPay,movements);
const monthKeys = new Set([
 ...wash.map(r=>monthKey(r.properties['작업일']?.date?.start?.slice(0,10))),
 ...dailyPay.map(r=>monthKey(r.properties['업무일']?.date?.start?.slice(0,10))),
 ...movements.map(r=>monthKey(r.date)),
 ...payroll.map(r=>monthKey(r.properties['지급 예정일']?.date?.start?.slice(0,10)))
].filter(Boolean));
const byMonth = Object.fromEntries([...monthKeys].sort().map(month=>[
 month,makeStats(
   wash.filter(r=>monthKey(r.properties['작업일']?.date?.start?.slice(0,10))===month),
   payroll.filter(r=>monthKey(r.properties['지급 예정일']?.date?.start?.slice(0,10))===month),
   dailyPay.filter(r=>monthKey(r.properties['업무일']?.date?.start?.slice(0,10))===month),
   movements.filter(r=>monthKey(r.date)===month)
 )
]));

const data = {
  byMonth,
  byPayPeriod,
  byCarClass,
  ...allStats,
  updatedAt: new Date().toISOString()
};
await fs.writeFile('data.json', JSON.stringify(data, null, 2) + '\n');
console.log('KPI data refreshed.');
