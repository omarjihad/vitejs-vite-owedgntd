/** القاموس مقسم لـ 256 ملف صغير، وكل كلمة تعرف ملفها من هالرقم */
export const SHARDS = 256;
export function shardOf(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  return (h ^ (h >>> 8) ^ (h >>> 16)) & (SHARDS - 1);
}
