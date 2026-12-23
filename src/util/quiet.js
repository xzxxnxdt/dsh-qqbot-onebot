// 时间相关的小工具。
//
// 安静时段（quiet hours）的逻辑以前在 index / mind / proactive / autonomous
// 四个地方各写了一份，完全一样。抽到这里，改一次就够。

/**
 * 判断某个小时是否落在安静时段里。
 *
 * @param {string} spec  形如 "2-8"：凌晨 2 点到早上 8 点；也支持跨夜如 "23-6"
 * @param {number} [hour] 小时数，默认取当前时间（测试时可以传固定值）
 * @returns {boolean}
 */
export function inQuietHours(spec, hour = new Date().getHours()) {
  const m = String(spec ?? '').match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return false;
  const start = Number(m[1]);
  const end = Number(m[2]);
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}
