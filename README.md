# 出口压机的工况诊断与停产检修排程服务

海外工厂按月购买液压压机维保。同一组压机有不同转速与加压工序；每分钟上传的振动峰值不能直接代表同一部件磨损，换夹具空转与带料工序也不能混算。本仓库在 Node.js 24 上实现一个**现场诊断与检修协调服务**：

- 接入仓库自带的设备消息协议替身 `tools/station.mjs`（TCP + 逐行 UTF-8 JSON），按流读取 `assets / packets / clocks / mode / signals / stores / visits / stops`（及可选 `receipts`）；
- 按时钟误差区间把采样时标映射到班组时间轴，判定空转/带载或“跨工况未知”，只对**已确定带载且转速相容**的样本套用班组限值，完成部件归属与诊断分级；
- 办理按工况复测（给出下次必须使用的工况、频带分量、转速区间与轴相位要求）、备件预订/调拨、停机窗口改期与实际检修登记；
- 强制执行现场约束：初步结论不得登记为确定停机；已被库房 `taken` 领取的备件绑定原设备、不可改拨；来件可回溯原设备与确认班次；
- 提供中文运营看板（HTTP）与 CLI 报告/剧本；用真实协议流量验证“新指令 + 复测回执改变诊断”的闭环。

所有设备、工位、订单标识均为合成数据；**项目只协调维护，不控制压机**。

## 目录

```
inputs.json                 合成现场资料（设备/采样/时钟/工况/校验规则/台账/到访/窗口）
tools/station.mjs           仓库自带设备消息协议替身（TCP 服务 + openStation 可内嵌）
tools/field-service.mjs    服务 CLI：report | demo | serve
tools/scenario-demo.mjs     两阶段场景验证：新指令 → 复测回执 → 诊断翻转 → 协调落地
src/engine.mjs              纯领域引擎：时标映射、工况判定、归属、诊断、台账约束、运营视图
src/station-client.mjs      协议客户端（分页游标、串行一问一答、receipt 校验）
src/station-process.mjs     以子进程启动真实 station 并收集 stdout 来件日志
src/service.mjs             编排层：刷新快照、动作下发与发送前硬约束、指令台账
src/http.mjs                无依赖 HTTP API
src/dashboard.html          中文运营看板（时间线/证据/追溯/操作表单，明暗主题）
src/report.mjs              终端中文报告渲染
test/domain.test.mjs        引擎单元测试（13 项，含夹具全部制约）
test/e2e.test.mjs           真实站点进程 + 回执场景 + HTTP 的端到端测试（3 项）
test/station.test.mjs       仓库自带协议测试（2 项，保持通过）
```

## 快速开始

```bash
npm test            # 全部 18 项测试（含真实 TCP 协议与子进程验证）
npm run report      # 自启站点读取 inputs.json，打印诊断/运营报告，不下指令
npm run demo        # 完整协调剧本：复测→检修登记→新订备件→窗口改期→调拨守卫，含站点日志
npm run scenario    # 两阶段回执闭环的独立场景验证（带逐项 ✅/❌）
npm run serve       # 启动 HTTP 服务与看板：http://127.0.0.1:8787
```

CLI 也可连接已经在运行的站点（先 `node tools/station.mjs inputs.json 4000`）：

```bash
node tools/field-service.mjs inputs.json report --station 127.0.0.1:4000
node tools/field-service.mjs inputs.json serve  --station 127.0.0.1:4000 --http 8787
node tools/field-service.mjs inputs.json demo   # 不带 --station 时会自行拉起 station 子进程（临时端口）
```

HTTP 接口：

- `GET /api/health`
- `GET /api/state` —— 经协议刷新后的完整快照（诊断、时间线、运营视图、台账）+ 指令/拦截台账
- `POST /api/actions` —— `{ "action": "retest"|"reserve"|"stop"|"repair"|"reallocate"|"playbook", ... }`；领域约束违例返回 `409` 与错误码（如 `PART_TAKEN_LOCKED`、`PROVISIONAL_ACK_REQUIRED`、`DIAGNOSIS_NOT_ACTIONABLE`）
- `GET /` —— 运营看板

## 现场资料语义（与 inputs.json 对应）

- `assets`：压机与部件对应；`unit: old/new` 表示采集盒代际（旧盒只报频带与本机计数，新盒还报转速与轴相位）。
- `packets[].local` 是设备**启动段内**的局部时标区间；`clocks[].delta=[min,max]` 是该盒相对班组时刻的偏移范围。样本在班组轴上的保守包络为 `[local[0]+delta[0], local[1]+delta[1]]`。
- `mode` 的 `shift` 区分 `unloaded`（空转/换夹具）与 `loaded`（带料工序），时段左闭右开。
- `signals` 是班组认可的校验单元 `{component, band, mode, minRpm, maxRpm, peakLimit}`；`minRpm/maxRpm/peakLimit` **只用于已确定带载且转速相容的样本**。负荷与频带-部件归属才是依据，峰值大小本身不是归属依据。
- `stores` 三类记录：`reserve` 只是待匹配预留；`request` 是备件需求；`taken` 是库房实物已领（`part` 指向预留/备件 id，`at` 为领取时刻）。
- `stops` 是实际可停时段，`confirmedBy` 为确认班次；诊断相容的部件仍受这些窗口约束。
- `visits` 记录复测到访；可选 `receipts` 流承载复测回执（可显式 `packets` 关联新采样）。

## 关键判定规则

1. **工况判定**：包络完整落在单一左闭右开时段 → `confirmed`；覆盖两种工况 → `ambiguous` 并给出各段交叠长度与边界，未知处写入结论；缺时钟记录 → `unknown`，不把局部时标硬放到班组轴。
2. **证据分级**：
   - `confirmed-over-limit`：工况确定为规则模式、转速在闭区间内、频带/部件匹配且峰值 > `peakLimit`（如 p1：P2/带载/rpm800∈[650,950]/bearing/12>9）。
   - `preliminary`：存在同部件同频带的高值线索但适用条件不满足（如 p0：包络 [16,23] 跨越 t=20 边界、旧盒无转速；仅带载交叠段 [20,23] 构成“见证范围”）。
   - 不予归属：频带不在该部件认可单元内（如 p2 是 P1 的 fixture 频带、rpm400 不在轴承单元 [650,950]），不能计入 BX 磨损。
3. **可比性**：只有同设备、同部件、同工况-频带-转速单元的相容样本才能成链；夹具高值、跨边界高值、另一台设备的高值不得串联成“连续磨损”。
4. **复测指引**：对 P1 这类初步结论，明确要求下次在**带载工序、转速 650–950、bearing 分量**并同时记录转速/轴相位、包络避开切换边界；短时空转复测只能排除空转/夹具类候选，不能完成带载轴承判定。
5. **备件与检修约束**：
   - `taken` 引用的备件锁定原设备（part1 ← tk-A @39 → P1，落在 slot-A [36,48] 内、确认班次 shift-a，追溯链完整）；`reallocatePart(part1 → P2)` 在**发送任何指令前**抛 `PART_TAKEN_LOCKED`。
   - 未被领取的 `reserve` 允许值班员改拨并留痕；`repair-record` 要求窗口、备件、领取来件与追溯链一致；初步诊断登记检修必须显式 `acknowledgeProvisional`，指令携带 `diagnosisConfirmed:false`。
   - P2 已有确认证据（p1）与较早窗口 slot-B [21,30]（shift-b）和需求 ask2，但当天唯一合适备件 part1 已被 P1 领取 → 正确协调是：**P1 检修继续（slot-A/shift-a/part1/tk-A），为 P2 新订 BX 并把 slot-B 改到 [48,60]**，使 shift-b 班在改期回执兑现后可继续生产；`ask2` 与新预留出现在“未兑现预留”视图。
6. **回执语义**：站点 `receipt` 只表示指令抵达终端；诊断与台账的业务变化以后续协议来件（新 `packets`、`receipts`、`stores.taken`）为准。服务每次 `refresh()` 都按游标重新读全量流，因此迟到/补传来件会真实驱动诊断翻转（见 `test/e2e.test.mjs` 与 `npm run scenario`）。

## 本地通讯协议（仓库自带替身）

使用 Node.js 24，启动监听回环地址的临时端口并输出含 `port` 的 JSON；需要固定端口时使用第二个参数：

```bash
node tools/station.mjs inputs.json            # 临时端口，stdout 首行 {"port": xxxxx}
node tools/station.mjs inputs.json 4000        # 固定 127.0.0.1:4000
```

TCP 上逐行 UTF-8 JSON：

- 读取请求：`{op:"read", stream, cursor, size}`；游标是从 0 开始的数组位置，页长 1..100；回复 `{kind:"page", stream, next, end, records}`。一页读取不推进其他连接，游标不是业务时间。
- 送入指令：`{op:"submit", id, data}`；终端把收到的内容写到自己的 stdout（`{"packet":{id,data}}`），并回 `{kind:"receipt", id}`。收讫仅表示消息抵达终端，业务行为及设备结果由对应来件证明。

## 测试与验证

- `test/station.test.mjs`：仓库原有协议契约（分页、重连读、submit 日志、越界游标报错）。
- `test/domain.test.mjs`：13 项纯引擎断言，覆盖题设全部制约（跨边界包络、见证范围、相容判定、夹具排除、趋势禁止、追溯链、锁定/可拨、运营视图、台账合并、乱序与缺时钟）。
- `test/e2e.test.mjs`：
  1.  spawn 真实 `tools/station.mjs` 子进程，客户端走真实 TCP 分页；`runPlaybook` 的 4 条指令在站点 stdout 的 `{packet}` 日志中逐字核对（kind、目标工况/分量/转速、追溯链、改期窗口），守卫拦截的调拨不出现在日志；
  2.  用 `openStation` 在回环 TCP 上构造两阶段场景：P2 初始无证据 → 下发真实复测指令 → 注入 `rcpt-1` 回执与 p1 来件 → 服务重读后诊断翻转 → 预订/改期落地；
  3.  启动真实 HTTP 服务验证 `/api/state`、`/` 看板、动作派发与 409 守卫。

运行 `npm test` 应得到 `tests 18 / pass 18`。
