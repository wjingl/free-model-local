# trae 积分「根本没领到」前端展示层审计

审计对象：`packages/dsh-free-model-local/client/index.js`（设置页账号 Tab / 签到卡 / 积分胶囊 / 余额核对）、`packages/dsh-free-model-local/index.js`（宿主 creditsView / claimAllChannels）、`core/vendor/channel-pack/src` 下的 `channel-pack-rpc.ts`、`usage-badge.ts`、`trae-credits.ts`、`auto-checkin.ts`。
证据样本：`tmp-ui-audit-credits4.json`（本机 force=true 实拉 2026-11-17T00:52:29Z）、`tmp-ui-audit-balance.json`、`data/checkin-tail.json`，另引用 Lead 00:59:04Z 的 force 实拉。
标注：行号会漂，每条同时给函数名；「实测」= 有样本支撑，「代码契约」= 仅读源码。

---

## 一、结论（5 条）

1. **卡片上的数字就是「剩余积分」本身**：${usage.badge} → ${fetchTraeCreditBalance} 的 ${total += pkg.remaining}（trae-credits.ts:377）→ 宿主 ${creditsView} 的 ${account.total}（index.js:4125）→ 客户端 ${creditText}（client:831-842）→ ${fmtNumber}（client:355-360）。它与签到返回值、claimed 计数**没有任何耦合**，签到成功也不会让它改变。
2. **不存在「拿 summary 冒充余额」的假成功**：读不到时显示「— / 积分待读取」，失败文本原样显示，${balanceProof} 缺失时明确写「余额接口本轮读取失败…不代表签到没发生」（index.js:4062-4063）。但有**三处展示层假象**，任一都足以让人得出「没领到」：
   (a) ${creditPackages} 只渲染 ${remaining/total}、**从不渲染 used**，且「余额在未展开包里」的警示要求 ${total>0} —— 于是「领到并今天用光」与「今天没签」渲染完全一致（badge 0 + 四行全暗 + 无警示）；
   (b) 签到成功后**不刷新积分**（client:2319-2322 只 ${setCheckin}），胶囊停在签到前的值；
   (c) 签到卡 headline 的「+X 积分」取服务端 ${summary.totalCredit}，与「余额前后差」是两套独立口径，余额没动时照样写「+X 积分」。
3. **口径缺陷由宿主层引入**：channel-pack 注释明确「totalCredit 跨单位求和，展示路径**必须**用 totalByUnit」（auto-checkin.ts:278-286），服务端文案已切到 ${formatClaimGains(totals.totalByUnit)}（auto-checkin.ts:356-360、405-425）；而宿主 index.js:4004-4009 **优先取被警告的 totalCredit**，只有缺失才回落 ${totalByUnit.credit} —— 把上游的修复又绕了回去。
4. **没有跨渠道包错位**：包按 provider 从 ${usage.badge} 取（index.js:4105），账号以 ${accountId} 对齐（index.js:4123），包名用 ${display_desc}（trae-credits.ts:365）。实测 trae 三账号包名集合 = {签到奖励, 每月登录赠送, 新用户福利}，符合上游形态。真实问题是**聚合掩盖**：provider 胶囊只累加成功账号（index.js:4152），「余额查询失败」的账号在胶囊层不可见。
5. **数字本身两处脏点**：${fmtNumber} 仅对 ≥1000 取整，故 trae 渠道胶囊实测渲染 ${215.16839999999996 credits}；而 ≥1000 被截成 ${1K/8K/71M}，1100.42 与 1300 无法区分。

**对用户症状的最短解释（按可能性）**：
A. 分**确实到账了**，但当天已用光 / 余额归零，界面无法与「没签到」区分（主因）；
B. 领到了，但看的是签到后没刷新的旧胶囊；
C. 「+X 积分」与「余额没有变化」同屏，用户信了后者。

---

## 二、逐问取证

### Q1 那个数字取自哪
- 入口：client:1061（provider 胶囊 = ${creditText(providerCredit(id))}）、client:1099（账号行）、client:1101（明细 = ${creditPackages(entry)}）。
- 索引：client:823-829 以 ${account.id} 平铺 ${credits.providers[].accounts[]}。
- 文本：client:831-842 ${creditText}：${total = Number(entry.total)||0}；无 feed → 「—」+「积分待读取」；${title} 挂包明细。
- 数字格式：client:355-360 ${fmtNumber}。
- 宿主：index.js:4102-4153 ${creditsView}：rpc ${usage.badge}（:4105）→ ${balance = entry.balance ?? (typeof entry.total === 'number' ? entry : null)}（:4109）→ ${total: Number(balance?.total)||0}（:4125）→ provider 求和（:4152）。
- RPC：channel-pack-rpc.ts:4109-4118 ${case 'usage.badge'} → ${usageBadge.read(provider, force?{force:true}:{})}。
- 上游：trae-credits.ts:316-380 ${fetchTraeCreditBalance}：POST ${TRAE_ENT_USAGE_PATH {require_usage:true, req_source:2}}；${credits_limit<=0} 跳过（:345）；${used = usage.credits_amount}（:347-350）；${remaining = creditsLimit - used}（:367）；${total += pkg.remaining}（:377）；${expire_time} 秒×1000（:359-360）。
- 缓存：usage-badge.ts:63 ${BADGE_TTL_MS = 120_000}、:72 失败 15s、:171-185。→ 默认是**2 分钟前**的读数；手动刷新 / 签到核对走 ${force:true}。

### Q2 读不到 / 失败 / 为 0 的降级
- 无 feed：${creditText} 首行 ${—} + 「积分待读取」。
- ${total===0}：仅加 ${data-empty='true'} 样式（client:839），文案仍是 ${0 + unit}。
- 账号级失败：条目带 ${error}（index.js:4142），但 ${creditText} **忽略 error**，只有 ${creditPackages} 原样显示（client:850）→ 失败账号在胶囊里显示成「0 积分」，与真的 0 同形（实测 ${lobsterai-1280d6f8} 已如此）。
- provider 级：index.js:4150 硬编码 ${error: ''}，仅 rpc 抛异常时才写（:4154-4155）；:4152 求和跳过失败账号 → 部分失败被吞。
- **没有**任何地方拿 ${status.dailyCredit / checkin.summary} 充当余额（全文件 grep ${summary} 只命中 CSS 标签 client:239）。

### Q3「本次领取 N 个账号 / 真正到账 +N」的 N
- 「本次领取 N 个账号（+X 积分）」：index.js:4043，N = ${counts.claimed}；UI 徽标 client:959 = ${checkinCounts.claimed}；补漏徽标 client:989 = ${checkin.tail.counts.claimed}。
- 「+X 积分」的 X：index.js:4004-4009，**优先 summary.totalCredit**。
- 「真正到账 +N」：index.js:4049-4064，force 前后各量一次（:3959-3974），两端都拿到才 ${ok:true}，逐账号 delta（:4056），${gained = Σ正delta}（:4059）。
- 取不到时：index.js:4062-4063 给 ${ok:false + reason}，UI client:1011 原样显示 → **无假成功态**。
- 但 client:1010 在 ${ok:true && deltas.length===0} 时断言「今天该领的都已经领过了」——**推断而非证据**（本轮可能真领了，但包粒度替换或上游延迟使净值不变）。
- 矛盾点：X 与 gained 互不校验，可同屏出现「+150 积分」+「余额没有变化」。

### Q4 名称 / 包错位
- 无错位（见结论 4）。风险点（未触发）：client:823-829 以 ${account.id} 为键跨 provider 覆盖。
- 真实问题：聚合掩盖（index.js:4152）——「lobsterai-1280d6f8」的「余额查询失败」在 provider 胶囊「1100.42」里完全不可见。

### Q5 客户端 vs 服务端对同一 trae 账号
**口径不同，不是同一个数**：
- 客户端 = 全部包 ${remaining} 之和（trae-credits.ts:377）；
- 服务端 ${summary.totalCredit} = 跨单位求和（auto-checkin.ts:278-286 明确警告），${totalByUnit.credit} 才是积分口径；
- 宿主优先用了前者（index.js:4004-4009）。
→「客户端 0 积分 / 服务端 +N 积分」可以同时成立且都不算撒谎，因为量的不是同一件事。同屏展示必须各带口径，或统一口径。

---

## 三、Lead 追加两问（2026-11-17 09:03，正面回答）

### N1「今天没签到」与「今天领到了但已用光」是否不可区分 —— **是，完全不可区分，且是本次症状的直接成因**

判定链（client:848-875 ${creditPackages}）：
- 只渲染 ${remaining/total}（:866-867），${item.used} 从未出现在任何一栏（宿主 index.js:4131 已下发，白传）；
- 「余额在未展开包里」警示（:872-874）要求 ${allShownEmpty && total0>0 && active>0}，而徽标 ${total===0} 时 ${total0>0} 不成立 → **不警示**；
- 于是两种现实状态输出同一 DOM：今天没签（今日包不存在）= badge 0 + 四行全暗 + 「另 N 个包」+ 无警示；今天签了并用光（今日包 remaining≈0、used≈100）= **完全相同**；
- 可区分的信息**就在数据里**（${item.used}、${item.expiresAt} 的日期、${packagesActive}），UI 一个都没用。

实测对照：Lead 载荷 ${trae-688643da} badge=0 / active=0，今日包 remaining=0.84、used=99.16（即「领了并用掉」）；${trae-b9210fef} 17 个包 active=0 全用光；而 ${trae-f28c1b1e} 仍有一条「签到奖励 100/100 · exp=2026-12-17」未动用（今天生成的包）——**当天领取确实发生过**，只是没有任何一处 UI 说「今天已领」。

（附：我本地 00:52:29Z 样本里 688643da 今日包 remaining=26.69、active=1，与 Lead 00:59:04Z 的 0.84、active=0 不矛盾——7 分钟内确有消耗，方向与 ${total = Σremaining} 一致，故「badge 0 与收入矛盾」一说不成立，此条无需再复核。）

### N2 ${packagesRestRemaining=0} 时只显示「另 N 个包」是否死分支 —— **对 trae 是死分支；全局不是死代码，但接近恒不命中**

- 代码：client:869-871 ${rest>0 ? (restRemaining>0 ? '另 N 个包 · 含 X 积分' : '另 N 个包') : null}。
- 上游：index.js:4141 ${packagesRestRemaining = ordered.slice(4).reduce(Σ remaining)}；${ordered}（:4115-4120）按「有余额优先、同档到期升序」，:4121 取前 4。
- 故 **${restRemaining>0} ⟺ ${packagesActive>4}**（有余额的包多于 4 个才会被挤出 4 行），是可判定的等价条件，不是概率。
- 实测 17 个账号 ${packagesActive} 最大 = 9（${lobsterai-9001cb2c}，9 个「每日登录奖励」均有余额）→ 该账号会渲染「另 5 个包 · 含 X 积分」；trae 三账号 active ≤ 2 → **对 trae 恒为 0，永远只见「另 13 个包」而无金额**。
- 注意：我本地样本缺 ${packagesRestRemaining} 键（${hasRestKey=false}，但 ${packagesActive} 已在），说明该样本早于新增字段的宿主版本；Lead 已确认当前 bootId 下发该字段。
- 判定：**不要按死代码删**。真问题是文案在「4 行全是死包、还有 13 个包」时给不出任何金额，等于没回答「钱在不在」。应改按 ${packagesActive} 分支（R4）。

---

## 四、根因
1. **展示层（主因）**：把「剩余」当唯一真相、丢弃 used、不区分「今日包存在但用尽」与「今日包不存在」→ 0 + 全暗 + 无警示 = 读作「没领到」。
2. **交互（助推）**：签到成功后不刷新 credits（client:2319-2322），2 分钟 TTL 旧值继续显示（usage-badge.ts:63）。
3. **口径混用（宿主）**：headline 用 ${summary.totalCredit}（index.js:4043）而非余额差，且优先取被官方标注「跨单位求和」的字段（:4004-4009 vs auto-checkin.ts:278-286）。
4. **非主因**：签到本身**没有**静默失败证据；用户报的「根本没领到」在数据上更接近展示问题。b9210fef 的 0 是「已用光」，不是「没发」。

---

## 五、建议修复（最小改动，按优先级）
- **R1（必做，疗效最大）** client:848-875 ${creditPackages}：渲染 used 并给「已用完」态。行文案改为「名称 剩余/总量 · 已用 N · M 到期」；${remaining<=0 && used>0} 时加 ${el(Badge,{text:'已用完',tone:'plain'})}，别只靠 ${opacity:0.55}。判据来自已下发的 ${item.used}（index.js:4131），**无需新 RPC**。
- **R2（必做）** 区分「今日是否已领」：用签到侧既有证据（${checkin.tail.channels / checkin.accounts} 的 ${claimed | already-claimed}，index.js:4015-4024）按 provider 显示一行「今日：已领取 / 未生成 / 不支持」，与余额并列，别让余额独自背「有没有领到」。
- **R3（必做）** index.js:4004-4009 改为**先 ${totalByUnit.credit}、再回落 ${totalCredit}**；:4043 的「+X 积分」仅在 ${balanceProof.ok===true && deltas.length>0} 或 ${totalByUnit.credit>0} 时出现，否则只写「本次领取 N 个账号（到账未核对）」。
- **R4（必做）** client:869-874 改按 ${packagesActive} 分支：「另 N 个包（其中 M 个还有余额）」/「另 N 个包（均已用完）」，宿主 :4136-4141 补下发 ${packagesRestActive = ordered.slice(4).filter(remaining>0).length}。**不要删这个分支**（trae 恒不命中，lobsterai 命中）。
- **R5（建议）** client:2319-2322 ${checkin.run} 成功后补 ${setCredits(await host.credits({force:true}))}，让「立即签到」当场更新徽标。
- **R6（建议）** client:355-360 ${fmtNumber}：${<1000} 时 ${Math.round(n*100)/100}；${>=1000} 保留一位小数（1.1K / 8.0K），避免 ${215.16839999999996} 与 ${1100.42→1K} 两种失真。
- **R7（建议）** client:831-842 ${creditText}：${entry.error} 非空时渲染「—」+ 悬停错误，不要渲染「0 积分」（当前 ${lobsterai-1280d6f8} 即如此）。

---

## 六、未验证 / 限制（未做进一步探测）
1. ${packagesRestRemaining / packagesRestActive} 在新 bootId 下的实拉值：本地样本早于新增字段，N2 的「lobsterai 命中、trae 不命中」是按代码等价条件推导，未在同一载荷里实证。
2. 网页控制台侧（${core/packages/standalone/frontend/}：任务书写 ${overview.tsx}，目录内实为 ${usage.tsx}）本轮未取证，**不对网页控制台是否也显示 0 下结论**。
3. ${summary.totalCredit} 在含 zcode 的混合轮次里的实际取值：当前 ${checkin-tail.json} 为 ${claimed=0, alreadyClaimed=10}，无发放轮次可实测；「跨单位求和」是代码契约成立的风险，不等于已发生。
4. 今日包有效期规则（${expire_time} 秒级、到期 = 领取日 + 30/31 天）仅两个样本支撑；R2 若改用日期判据需先确认。

---

*本报告只读源码与既有采样：未改源码、未写 data/、未触发签到。*
