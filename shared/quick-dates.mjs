// 表单里的快捷时间：从今天起算，落在上午 9 点，返回 datetime-local 的值。
export const QUICK_DATE_CHIPS = [["+2天", 2, 0], ["+1周", 7, 0], ["+2周", 14, 0], ["+1月", 0, 1], ["+3月", 0, 3], ["+6月", 0, 6]];
export function quickDateTime(days, months, from = new Date()) {
  const d = new Date(from.getFullYear(), from.getMonth() + months, from.getDate() + days, 9, 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
}
