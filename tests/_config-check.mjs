// 一次性自检：config schema 载入 + 默认值 + 插件模块能否 import（跑完可留着）。
//
// 为什么值得留：改 schema 或者改 import 的时候，这类错误要到 DSH 真正加载
// 插件那一刻才炸，日志里只有一句很短的加载失败。这里提前一步炸出来。
import ConfigSchema from '../src/config.js';

const s = ConfigSchema({});
console.log('learn       =', JSON.stringify(s.learn));
console.log('android     =', JSON.stringify(s.android));
console.log('bubble      =', s.bubbleMaxChars, s.maxBubbles);
console.log('personaFile =', JSON.stringify(s.personaFile));
console.log('mind        =', JSON.stringify(s.mind));

const mod = await import('../src/index.js');
console.log('index.js 导出 =', Object.keys(mod).join(',') || '(default)');
console.log('OK');
