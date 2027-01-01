// test/_support/cordis-ctx.mjs — Cordis 宿主形态的 ctx 替身（读未 inject 属性即抛）。
//
// 真宿主的 ctx 是 @deepseek-ai/cordis 的 Proxy：只对 inject 过的服务放行属性读取，读未声明的
// 属性本身即抛 `cannot get property "<prop>" without inject`（抛点 @deepseek-ai/cordis/lib/index.js:675）。
// 假宿主 makeCtx 是普通对象，读不到的属性只回 undefined——于是「探测式读 ctx.stat」这种写法在单测里
// 永远绿、真宿主目录导入必挂。本替身把这条宿主差异钉进测试：只放行 fs / tools / sessionPersistence /
// get / inject / on / effect（即 lib/index.mjs inject 的服务），其余属性读取抛错，与真宿主同形。
//
// 与 #145 officeace 用例里的同名桩保持一致（那份归 #145 PR，不跨 PR 改动）。
export function cordisLikeCtx(baseCtx) {
  const allowed = new Set(['fs', 'tools', 'sessionPersistence', 'get', 'inject', 'on', 'effect'])
  return new Proxy(baseCtx, {
    get(target, prop, receiver) {
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      return allowed.has(prop) && Reflect.has(target, prop)
    },
  })
}
