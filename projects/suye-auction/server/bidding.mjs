export const DEFAULT_STEPS = [
  [0,5], [200,10], [1000,50], [5000,100], [10000,200],
  [50000,500], [100000,1000], [200000,2000], [300000,5000], [500000,10000]
];

export class ApiError extends Error {
  constructor(message, status = 400, code = 'INVALID') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function check(condition, ...args) {
  if (!condition) throw new ApiError(...args);
}

export function integer(n, min = 1, max = 1_000_000_000) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

export function validateSteps(steps) {
  check(Array.isArray(steps) && steps.length >= 1 && steps.length <= 64, '阶梯应为 1 至 64 档');
  for (const [i, row] of steps.entries()) {
    check(Array.isArray(row) && row.length === 2 && integer(row[0], 0) && integer(row[1]), '阶梯下限与步幅必须为整数，步幅必须大于零');
    check(i === 0 ? row[0] === 0 : row[0] > steps[i-1][0], '阶梯下限须从 0 开始并严格递增');
  }
  return steps;
}

export const stepAt = (price, steps) => steps.findLast(([from]) => price >= from)[1];

// Move by entire bands, even for a large manually entered price. The next
// increment is always determined by the pre-increment price.
export function reachable(from, to, steps) {
  if (!integer(to, 0) || to < from) return false;
  let price = from;
  for (let i = 0; price < to && i < steps.length; i++) {
    const upper = steps[i+1]?.[0] ?? Infinity;
    if (price >= upper) continue;
    const inc = steps[i][1];
    price += Math.ceil((Math.min(upper, to) - price) / inc) * inc;
  }
  return price === to;
}

// Only the incumbent can have unspent proxy authority. Every unsuccessful
// challenge has already exhausted its limit. The transaction that committed
// the incumbent always precedes a tie, even within the same millisecond.
export function compete({ price, leader, ceiling }, bidder, mode, amount, steps = DEFAULT_STEPS) {
  check(mode === 'live' || mode === 'proxy', '请选择实时出价或代理出价');
  check(integer(amount, 0), '出价必须为非负整数，最大 10 亿元');
  check(!leader || amount > price, '价格已有变化，请刷新后加价', 409, 'STALE_PRICE');
  check(reachable(price, amount, steps), '出价不符合竞价阶梯', 400, 'BAD_STEP');
  const rows = [];
  const record = (user, value) => rows.push([user, value]);
  const result = (leader, price, ceiling) => ({ leader, price, ceiling, rows });
  if (!leader) {
    record(bidder, price);
    return result(bidder, price, mode === 'proxy' ? amount : price);
  }
  if (leader === bidder) {
    check(mode === 'proxy', '您已领先，无需再次实时出价', 409, 'LEADING');
    check(amount > ceiling, '新代理价须高于原上限，调低请先取消代理');
    return result(leader, price, amount);
  }
  if (amount <= ceiling) {
    record(bidder, amount);
    record(leader, amount);
    const defended = Math.min(ceiling, amount + stepAt(amount, steps));
    if (defended > amount) record(leader, defended);
    return result(leader, defended, ceiling);
  }
  if (mode === 'live') {
    record(bidder, amount);
    return result(bidder, amount, amount);
  }
  // Append both contested bids only when this price hasn't been shown yet.
  if (ceiling > price) {
    record(bidder, ceiling);
    record(leader, ceiling);
  }
  const winning = Math.min(amount, ceiling + stepAt(ceiling, steps));
  record(bidder, winning);
  return result(bidder, winning, amount);
}
