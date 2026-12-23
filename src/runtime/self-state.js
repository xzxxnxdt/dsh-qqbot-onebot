// 她的自我状态（心情 / 精力等），持久化到 data/self_state.json。
// thinkOnce 读取它，念头生成后把新的 mood 写回。

import fs from 'node:fs';
import path from 'node:path';

export function createSelfState(dataDir) {
  const file = path.join(dataDir, 'self_state.json');
  return {
    read() {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
      } catch {
        return {};
      }
    },
    write(patch) {
      try {
        const cur = this.read();
        const next = { ...cur, ...patch };
        fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
      } catch {
        // 心情状态写失败不影响念头生成
      }
    },
  };
}
