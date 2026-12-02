# API 规格

> Next.js App Router 的 Route Handlers（`app/api/**/route.ts`），返回 JSON。
> 分三层：`src/domain/`（纯函数：价格、名额、截止、状态机，不碰数据库和系统时间）→ `src/server/`（数据库事务、发邮件）→ `app/api/`（薄薄一层：校验输入、取当前时间、调用 server、转成 HTTP 响应）。
> 所有输入用 Zod 校验。日期格式 `YYYY-MM-DD`（芝加哥当地日期），时间戳用 ISO 8601 UTC。金额是美分整数。

## 1. 错误格式

```json
{ "error": "FULL", "message": "这一天的预订名额已经满啦，可以选择下一个有空位的日期～", "suggestion": "2026-10-31" }
```

| error | HTTP | 含义 |
|---|---|---|
| `VALIDATION` | 422 | 输入不合法（附 `fields`） |
| `ORDERING_DISABLED` | 409 | 接单开关关闭 |
| `DATE_CLOSED` | 409 | 不是开放日期 |
| `CUTOFF_PASSED` | 409 | 已截止 |
| `PRODUCT_UNAVAILABLE` | 409 | 有商品暂停或下架 |
| `QTY_LIMIT` | 409 | 超过每单上限 |
| `FLAVOR_REQUIRED` | 400 | 商品有在售口味但该行没有选择，附 productId |
| `FLAVOR_UNAVAILABLE` | 400 | 口味不存在、已停用或不属于该商品，附 productId、flavorId |
| `FULL` | 409 | 面团或独立限额已满（附 `suggestion` 或 null） |
| `DELIVERY_FULL` | 409 | 配送已满，自提仍可 |
| `WEEKDAY_UNAVAILABLE` | 409 | 购物车里有商品这天（星期几）不能取（D115），附 `productIds` |
| `RATE_LIMITED` | 429 | 太频繁（同一 IP 10 分钟最多 5 笔，D86；同一微信号同一取货日最多 2 笔未确认订单） |
| `NOT_CANCELLABLE` | 409 | 当前状态不能取消 |
| `OVER_LIMIT` | 409 | 店主操作超限，附 `violations`，可带 `override` 重试 |
| `STALE` | 409 | 店主在另一个页面已经改过这笔订单 |
| `UNAUTHORIZED` | 401 | |
| `NOT_FOUND` | 404 | 包括错误的订单链接 |
| `INTERNAL` | 500 | 服务器内部错误（不返回任何细节，`message` 为「提交失败，请稍后再试」） |

`message` 是可以直接显示给顾客或店主看的中文。

## 2. 顾客接口（不需要登录）

### GET /api/menu

```json
{
  "orderingEnabled": true,
  "products": [{ "id": "…", "name": "奶酥红豆包", "description": "…", "imageUrl": null, "images": [], "field": { "bg": "#EFE7DA", "ink": "#…", "ink2": "#…" },
                 "unitPriceCents": 249, "bundleSize": 4, "bundlePriceCents": 899,
                 "status": "ACTIVE", "leadDays": 1, "pickupWeekdays": [], "isNew": false }],
  "pickupNote": "自提时间在下午 5 点以后，具体时间微信确认",
  "deliveryFeeCents": 500, "freeDeliveryMinCents": 2500, "maxQtyPerItem": 8
}
```

`pickupWeekdays`：可取货的星期几（0 = 周日 … 6 = 周六），`[]` = 每天（D115）。`images`：公开照片地址，按显示顺序，封面在前，0–6 张；`imageUrl` 永远等于 `images[0] ?? null`。`field`：这款商品的首页颜色（背景、字色、次要字色，十六进制），永远有值（没设置时是奶白）。订单视图里的商品 `imageUrl` 仍是封面。

不返回任何克数、上限、已用量或 `newUntil`。`ARCHIVED` 商品不返回。

`isNew: boolean`（D179 / N1）：服务器以本次请求时间计算 `now < newUntil`，空值或恰好到期均为 false。新品排在前面，每组内保持原有 `sortOrder ASC, name ASC` 顺序。首页缓存保存内部数据，在缓存读取之后按请求时间计算标记及顺序并去掉 `newUntil`，因此到期无需写库或等待缓存刷新。

### POST /api/availability

请求：`{ "items": [{ "productId": "…", "qty": 4 }], "fulfillment": "DELIVERY" }`

响应：

```json
{
  "orderingEnabled": true,
  "pricing": { "subtotalCents": 1998, "deliveryFeeCents": 500, "totalCents": 2498, "freeDeliveryGapCents": 502 },
  "cartProblems": [],
  "dates": [
    { "date": "2026-10-30", "state": "AVAILABLE", "cutoffAt": "2026-10-30T01:00:00Z", "cutoffLabel": "10/29 周四 20:00 截止" },
    { "date": "2026-10-31", "state": "FULL",
      "hints": [{ "kind": "REDUCE", "remove": [{ "productId": "…", "qty": 1 }] },
                { "kind": "SPLIT", "reason": "CAPACITY", "here": [{ "productId": "…", "qty": 2 }],
                  "rest": [{ "productId": "…", "qty": 1 }], "restDate": "2026-10-30" }] },
    { "date": "2026-11-01", "state": "DELIVERY_FULL" },
    { "date": "2026-11-02", "state": "WEEKDAY",
      "hints": [{ "kind": "SPLIT", "reason": "WEEKDAY", "here": [{ "productId": "…", "qty": 2 }],
                  "rest": [{ "productId": "…", "qty": 1 }], "restDate": null }] }
  ]
}
```

- `state`：`AVAILABLE` / `CUTOFF` / `WEEKDAY` / `FULL` / `DELIVERY_FULL`（优先级见 `CAPACITY_RULES.md` §7）。`WEEKDAY`：这天开放、没截止，但购物车里至少有一款商品这天（星期几）不能取。只列出今天之后、60 天之内的开放日期。
- `hints`（可选）：只出现在 `FULL` / `WEEKDAY` 的日期上，而且只有算得出提示时才有（规则见 `CAPACITY_RULES.md` §7.2）。只有购物车数量，没有克数、上限、已用量、剩余量。`REDUCE`：购物车去掉 `remove` 后，这天能作为一单放下。`SPLIT`：这天先下 `here`，`rest` 留在购物车；`restDate` 是 `rest` 单独能订的最近日期（`WEEKDAY` 时可能为 `null`）。
- `cartProblems`：例如 `[{ "productId": "…", "error": "QTY_LIMIT" }]`。
- 只是展示用，不锁任何东西。

### POST /api/orders

请求：

```json
{
  "items": [{ "productId": "…", "qty": 4 }],
  "pickupDate": "2026-10-30",
  "fulfillment": "PICKUP",
  "wechatId": "bunny_fan_01",
  "note": "",
  "idempotencyKey": "uuid",
  "website": ""
}
```

- `website` 是给机器人的陷阱字段，前端隐藏。不为空时返回 422 `VALIDATION`，提示文字是笼统的"提交失败，请稍后再试"，不写进数据库。
- 成功：`201 { "orderNo": "1030-004", "viewToken": "…", "url": "/o/<viewToken>" }`
- 同一个 `idempotencyKey` 再次提交：`200`，返回同一笔订单。
- 失败：见第 1 节。`FULL` 时附 `suggestion`。
- 流程见 `DATA_MODEL.md` 第 4 节。

### GET /api/o/{token}

返回顾客能看到的内容：订单号、明细（名称、数量、行金额、`imageUrl`：商品的公开照片，没有照片或商品已删除时为 `null`）、小计、运费、总额、取货日期、自提或配送、顾客版状态文案（`DATA_MODEL.md` 第 2 节）、店主微信号、`pickupNote`、`canCancel`、`cancelDeadlineLabel`。

**不返回**：内部状态枚举以外的任何内部字段、付款信息、其他订单的任何信息。token 不存在一律返回 404，不区分"格式错"和"不存在"。

### POST /api/o/{token}/cancel

- 可以取消的条件见 `CAPACITY_RULES.md` 第 9 节。
- 成功 `200`，写日志，入队 `customer_cancelled:<id>` 通知。
- 已经是已取消状态：`200`（幂等）。
- 已截止：`409 CUTOFF_PASSED`，`message` 为"已过取消时间，请微信联系店主"。

### GET /api/images/{key}

商品照片（公开，不需要登录）。`key` 形如 `<商品id>/<32位随机十六进制>.<jpg|png|webp>`，格式不对或不存在返回 404（`..` 等路径一律 404）。返回文件本身，带 `Cache-Control: public, max-age=31536000, immutable`（key 是随机的，换照片就换 key）和 `X-Content-Type-Options: nosniff`。文件存在 Netlify Blobs（store `product-images`），在 Netlify 上不需要任何密钥；本地开发和测试用内存存储。

### 游戏大厅与本周发奖游戏（D133、D134）

`GET /api/game/hub`（公开，`Cache-Control: no-store`）→
`{ week: { start, end }, prizeGame: "BIG" | "TU", games: [{ kind, name, href, weekBest: number | null }] }`。
周日期是 America/Chicago 的周一到周日（`YYYY-MM-DD`）。只返回已启用游戏的名字、链接和有效周榜最高分；无人上榜为 `null`，0 分保留为 0，不返回昵称、微信号或内部局记录。现有启用列表在 `src/lib/gameCatalog.ts`，第三个游戏接入时再加入。

首次读取该周时持久化随机发奖游戏，排除上周选择；并发读取不会重复抽取。周一冠军 cron 也会初始化新一周。

- `GET /api/admin/game/prize` → `{ weekKey, game, chosenBy: "RANDOM" | "OWNER", createdAt }`。
- `PATCH /api/admin/game/prize` `{ game: "BIG" | "TU" }` → 同上。仅可改当前周，不接受 `week` 或其他字段。需要后台登录、同源 Origin；非法或未启用游戏为 `422 VALIDATION`。写入 `chosenBy = OWNER`，同一事务写 `game.prize` AuditLog（before / after）；重复相同 OWNER 选择不重复记日志。读取不覆盖手动选择。

### 消除大面包（D100–D105，`/api/game/**`，公开）

引擎在 `src/lib/game/`（纯 TS，固定步长 1/120 秒，只用 + − × ÷ 和 `Math.sqrt/min/max/abs/floor`，V8 和 JavaScriptCore 结果逐位一致）。服务端实现在 `src/server/game.ts`、`gameTiers.ts`、`gameWeek.ts`。三个接口都带 `Cache-Control: no-store`；JSON 内容类型必填，请求体有大小上限（start 4 KB，finish 64 KB）。

**`POST /api/game/start`** `{ wechatId, nickname }` → `201 { runId, seed, tiers: [{ id, radius, points, imageUrl, color: { bg, ink }, name }], expiresAt }`

- `wechatId` 规则同下单（1–40 字符）；`nickname` 去掉首尾空格后 1–10 个字符（按 Unicode 字符数），不能含控制字符、换行、双向覆盖字符。不合格 `422 VALIDATION`（带 `fields`）。
- 被禁的微信号（不区分大小写）：`422 VALIDATION`，`message` 为友好提示。
- `seed` 来自 `crypto.randomBytes`；每局只能结束一次。`expiresAt` = 开始之后的下一个周一 0:00（America/Chicago，夏令时自动处理），这一局在此之前都可以提交（D111，客户端存档用同一个时间作废）；没有 2 小时的限制了。
- `tiers` 按从小到大排列，最后一项 `id` 恒为 `"big"`。店主配置了至少 2 个商品等级就用店主的（`GameTier`），否则用在售商品（按菜单顺序，最多 8 个）+ 大面包，图为商品封面。`radius` 以棋盘宽度为 1，约 0.071 → 0.268（商品等级 0.071 → 0.215，大面包 0.268；D106）。每次只掉最小的 3 档，商品等级 ≥ 7 时 4 档；`points` 为合成出该级得分（等级序号的三角数 × 10，大面包等级也是），`color` 来自商品首页背景色。
- 这一份等级配置在开始时存进 `GameRun.tiersSnapshot`，之后改配置只影响新的局。
- 每个等级带 `name`（游戏专用面包自己的名字，否则是商品名；大面包是店名；只用于显示，不进重放快照）。没有图片的等级（游戏专用面包在店主上传图片之前）画成底色圆 + 名字的第一个字。

**后台等级接口**（`/api/admin/game/tiers`，需要登录 + Origin 检查，写入都记 AuditLog；商品等级 + 游戏专用面包合计最多 8 档、至少 2 档，`422 VALIDATION`）

- `GET`：`{ configured, tiers: [{ id, productId, productName, isBig, gameOnly, name, fieldColor, imageUrl, productImageUrl, color }], products }`。`gameOnly` = 没有商品的非大面包等级；`fieldColor` 是这一档自己的底色（空 = 用商品的）。
- `POST` `{}` 保存默认；`{ productId }` 加商品等级；`{ name, fieldColor }` 加游戏专用面包（`name` 去首尾空格后 1–12 个字符、无控制字符，`fieldColor` 为 `#RRGGBB`）→ `201`，审计 `game.tier.add`。
- `PATCH /tiers/{id}`：`{ productId }` 换商品；或 `{ name?, fieldColor? }` 改名字 / 底色（任何非大面包等级；`fieldColor: null` 恢复成商品的颜色，游戏专用面包不能清空底色）→ 审计 `game.tier.update`。
- `DELETE /tiers/{id}`、`PUT /tiers/order`、`POST|DELETE /tiers/{id}/image`：对游戏专用面包同样适用。
- 同一 IP 每小时最多 60 次（`RATE_LIMITED`，`game_start_ip:<ipHash>`）。

**`POST /api/game/finish`** `{ runId, drops: [{ x, at }] }` → `200 { score, best, rank, week: { start, end }, personalBest, newRecord }`

- `x` ∈ [0,1]，`at` 为投放时的模拟步数（整数 0–200000），`drops` 最多 600 个，相邻两次至少 30 步（冷却 0.25 秒）。形状不对、超限、冷却违规、游戏结束后还在投放，一律 `422 VALIDATION`，这一局保持未结束，可以再提交。
- 服务器用这一局的 `seed` 和开始时的等级快照重放（最后一次投放之后继续模拟到静止或游戏结束，把连锁合成算进去），分数以服务器为准；客户端发来的任何分数字段都被忽略。
- 一局只结束一次：重复提交返回已保存的结果（以第一次的投放记录为准），并发重复也只写一次。未知 `runId` → `404 NOT_FOUND`；到了 `expiresAt`（含这一刻）→ `422 VALIDATION`（「这一局已经过期，请重新开始」）；该微信号在此期间被禁 → `422 VALIDATION`。
- `weekKey` = 完成时刻所在周的周一（America/Chicago）`YYYY-MM-DD`。`best` 是该微信号（不区分大小写）本周最高分，`rank` 是本周排名（分数高在前，同分先完成者在前；隐藏的记录和被禁的微信号不参与），`week.start` 周一，`week.end` 周日。
- 引擎自己在 600 次投放（第 600 次之后冷却一过）或 200000 步（约 27 分钟）时结束游戏，客户端和服务器用同一套上限，所以很长的一局也能正常计分；超出上限的投放记录（601 条以上）才会被拒绝。
- 防作弊的真实时间检查：模拟的时长（`步数 / 120` 秒）不能超过从开始到提交的真实时间加 10 秒，否则 `422 VALIDATION`（真实玩家不可能比真实时间模拟得更快，这挡住"离线算好再一次性提交"）。
- 通过验证的局会保存证据，供店主发奖前人工确认（D103）：`GameRun.drops`（投放记录）、`dropCount`、`simSteps`（时长 = `simSteps / 120` 秒）。
- 跨周：周一 0:00（America/Chicago）之前开始的局，过了 0:00 就过期，不能再提交，所以一局永远算在开始的那一周（`weekKey` 仍按提交时刻计算，两者相同）。
- `personalBest`：该微信号（不区分大小写）所有时间的最高分，包括这一局；隐藏的记录不算。
- `newRecord`：这一局现在就是排行榜上的 `allTime`（全站历史最高）。因为同分时先完成的在前，这等于"分数严格高于之前所有算数的局"；全站第一局完成时也是 `true`。重复提交时重新计算（被别人超过后就是 `false`）。
- 同一 IP 每小时最多 60 次（`game_finish_ip:<ipHash>`）。

**`GET /api/game/leaderboard`** → `{ week: { start, end }, top: [{ rank, nickname, wechatMasked, score }] (最多 20), lastWinner: { nickname, wechatMasked, score } | null, allTime: { nickname, wechatMasked, score } | null, myBest?: number }`

- 每个微信号只出现一次（取最高分）。永远不返回完整微信号：前 2 位 + `***` + 后 2 位（4 位及以下：首位 + `***`）。
- `lastWinner`：上周 `GameAward` 指向的那一局；没有就是上周榜首。
- `allTime`（D113「👑 历史最高」）：所有周里已完成、未隐藏、微信号未被禁的局中分数最高的一局，同分先完成者在前；还没有这样的局时为 `null`。只有荣誉没有奖品。
- `myBest`：调用者在查询参数 `?wechatId=` 或请求头 `x-game-wechat` 里带上自己的微信号时返回本周最高分（没有记录时不返回该字段）。

服务端导出（给后台用）：`hasOrdered(db, wechatId)`（不区分大小写，存在状态不是 CANCELLED/REJECTED 的订单），`isBanned(db, wechatId)`，`maskWechat`，`weekKeyOf`、`weekRange`（`gameWeek.ts`）。

**后台排行榜接口**（`/api/admin/game/*`，需要登录 + Origin 检查，写入都记 AuditLog）。都接受 `?game=m3`（兔兔三连烤）、`?game=tu`（兔了个兔）或 `?game=big` / 不带（消除大面包，默认）；其他值 `422 VALIDATION`。禁止名单三个游戏共用（`/bans` 不看 `game`）。

- `GET /leaderboard?week=&game=` → `{ week, currentWeek, weeks, rows: [{ id, wechatId, nickname, score, finishedAt, verified, hidden, banned, ordered, dropCount, durationSec, suspicious, rank }], winner, bans }`，只含这个游戏的局和有局的周。兔了个兔：`dropCount` = 点击次数，`durationSec` = 最后一次点击的 `at` / 1000；`suspicious`（见下）。兔兔三连烤：`dropCount` = 交换步数，`durationSec` = 最后一步 `at` / 1000 四舍五入到秒。消除大面包的 `suspicious` 恒为 `false`。
- `PATCH /runs/{id}?game=` `{ hidden }`：这一局必须属于这个游戏，否则 `404`。
- `PATCH /award?game=` `{ week, contacted?, redeemed?, note? }`：每个游戏每周一条 `GameAward`；兔了个兔的审计 `entityId` 为 `TU:<week>`，兔兔三连烤为 `M3:<week>`。

### 兔了个兔（D121–D124，`/api/game/tu/**`，公开，C6）

引擎在 `src/lib/tu/`（见该目录 README），服务端在 `src/server/tu.ts`，排行榜、历史最高、个人最高的查询和消除大面包共用（`src/server/game.ts`，按 `GameRun.game` 分开）。规则和上面消除大面包完全一样，以下只写不同的地方。三个接口都带 `Cache-Control: no-store`，请求体上限 start 4 KB；finish 按 `MAX_TAPS × 30 bytes × 1.25 + 4 KiB` 推导（当前 754096 bytes）。

**`POST /api/game/tu/start`** `{ wechatId, nickname }` → `201 { runId, seed, tiers, expiresAt }`

- `tiers` 是消除大面包的面包等级去掉大面包（D123，`TierView` 形状相同：`id, radius, points, imageUrl, color, name`；兔了个兔只用 `id`、图片、颜色、名字），2–8 个，按等级顺序。少于 2 个（例如店里只有 1 个在售商品、店主又没配置）→ `422 VALIDATION`「兔了个兔还没准备好，请稍后再来」，不建局。
- 频率：同一 IP 每小时 60 次，key `tu_start_ip:<ipHash>`（和消除大面包分开计）。

**`POST /api/game/tu/finish`** `{ runId, taps: [{ id, at } | { p, at }] }` → `200 { score, best, rank, week, personalBest, newRecord }`（同消除大面包）

- `{ id, at }` 是点了一张牌（`id` 是牌的 id），`{ p, at }` 是用了一个道具（`p` 为 `"peek" | "bag" | "swap"`，D131）；两种写在同一个记录里，`at` 是从这一局开始（客户端）算起的整数毫秒，整体严格递增；合计最多 `MAX_TAPS`（20000）条。服务器用 `replayTu` 和开始时的等级快照重放（含道具、得道具和结束时的道具奖励；D141 每种最多 2 个，每 3 张订单的随机抽取命中已满类型时不发放、不重抽，仍消耗该次随机数）；被压住/不存在/已拿走的牌、没有或不能用的道具、游戏结束后还在点、形状不对（多余的键也算）、超限 → `422 VALIDATION`，这一局保持未结束。
- 引擎版本（C8）：`seed` 形如 `v4.<32 位十六进制>`，前缀是开局时的 `TU_ENGINE_VERSION`。版本和当前引擎不同的局（例如规则改动上线前开的局，旧种子是纯十六进制 = 版本 1）不能再提交，`422`「这一局已经过期，请重新开始」，不会按新规则错误重放；这些局本来也会在周一重置时过期，并像其他没结束的局一样被清理。客户端的自动保存键也带版本号，旧存档直接丢弃。
- 真实性检查：相邻两次点击至少 `MIN_TAP_GAP_MS`（120 ms）；最后一次的 `at` 不能超过开始到提交的真实时间加 10 秒。否则 `422`（「这一局的成绩没能通过验证」）。
- 没玩完（还没结束）的点击记录也可以提交，按已经得到的分数计。
- 保存证据（D103）：`drops` = 点击记录，`dropCount` = 点击次数，`playMs` = 最后一次 `at`，`suspicious` = 点满 `MAX_TAPS` 或点击间隔的中位数 < 300 ms。可疑的局照常上榜，只在后台标出来，店主发奖前看一下（脚本可以在客户端算出解法，服务器无法区分）。
- `消除大面包` 的 `runId` 交给这里 → `404 NOT_FOUND`（反过来也一样）。
- 频率：`tu_finish_ip:<ipHash>`，每小时 60 次。

**`GET /api/game/tu/leaderboard?wechatId=`** → 和 `/api/game/leaderboard` 同形状（`week, top, lastWinner, allTime, myBest?`），只算兔了个兔的局；`lastWinner` 看兔了个兔自己的 `GameAward`。

### 兔兔三连烤（D151、D154，S9，`/api/game/m3/**`，公开）

**`POST /start`** `{ wechatId, nickname, level? }` → `201 { runId, seed, tiers, expiresAt, weekKey, level, moves, target, tierCount }`。
省略 level 时从服务器本周最高通过关数继续；指定 N>1 必须同一微信号（trim 后大小写不敏感）本周通过 N−1，否则 `422 VALIDATION`。每次创建独立 GameRun，可无限重试。配置仍需六种面包，快照只取该关前 4/5/6 种。`m3Level(weekKey, level)` 为全体玩家生成同一 v3 seed 与规则，无密钥。

**`POST /finish`** `{ runId, moves: [{ a: { r, c }, b: { r, c }, at }] }` → `200 { score, level, passed, best, rank, week, personalBest, newRecord }`。
从头按开局周和关数重新推导规则、检查 seed/种类、回放；分数达标即过关，否则步数耗尽为失败。尚未结束的日志、结束后的动作、非法交换、额外 move 字段、非法坐标/时间均 `422`，不关闭局。`score` 为该次分数；`best` / `personalBest` 为通过关数。首次 finish 原子写入结果和证据；只有过关写 `passedAt = 服务器时间`。重复提交返回首次结果。v2 或缺少关数的旧局返回过期提示，不能获得关数。

**`POST /progress`** 沿用完整日志、前缀校验、8 秒节流、服务器回放和墙钟校验。只保存实时分数，不计通过、不解锁；排行榜的 live 标记表示该玩家正在挑战新的一关，名次保持已通过关数。

**`GET /leaderboard?wechatId=`** → `{ week, top, lastWinner, allTime, myBest?, liveScores, nextLevel }`；也支持 `x-game-wechat`。所有榜单 `score` 字段表示关数。每人本周最高已过关数，平手按该关最早服务器 `passedAt`，再按 id；隐藏/封禁排除。`nextLevel` 按已验证通过记录计算，隐藏不撤销解锁。无通过记录不入榜。

其他契约不变：周一 Chicago 00:00 重置；微信号公开脱敏；成功响应 `no-store`；相邻动作至少 150 ms，末步时间不超服务器经过时间 + 10000 ms；间隔中位数 <400 ms 标可疑但仍上榜。start/finish 各 IP 每小时 60 次，start body ≤4096 bytes，finish body ≤6346 bytes、最多 30 个输入（实际该关更少）。奖池仍受 `M3_PRIZE_FROM_WEEK` 控制，赢家为关卡榜第一。共享关卡逻辑在 `src/server/gameLevels.ts`。

### POST /api/assistant（小小🐰，D117、D118）

实现在 `src/server/assistant/`。需要 `Origin` 等于 `SITE_URL`（否则 `403 FORBIDDEN_ORIGIN`），JSON 内容类型，请求体最多 64 KB，`Cache-Control: no-store`。

请求：

```ts
{
  messages: { role: "user" | "assistant"; content: string }[]; // 1–12 条，每条 1–500 字符（按 Unicode 字符数），最后一条是 user
  cart: { productId: string; qty: number }[];                // 顾客纸袋，最多 50 行；只作为上下文
  fulfillment?: "PICKUP" | "DELIVERY";                         // 不填按自提查
}
```

返回：

- `200 { reply, suggestion?, remaining }`：`reply` 纯文本（去掉 HTML/Markdown/链接/不可见字符，最多 400 字符）；`suggestion = { items: { productId, qty, flavorId? }[], date: "YYYY-MM-DD" | null, note, fulfillment?: "PICKUP" | "DELIVERY" }`（`note` 最多 100 字符），只有模型调用了 `propose_cart` 且通过校验才有；`remaining` = 这个访客今天还能问几句。
- `429 { error: "ASSISTANT_LIMIT" }`：同一 IP 哈希每天（America/Chicago）20 句，或全站每天 500 句。先计访客、没超才计全站：访客自己超限不占全站额度；被全站上限拒绝的那一句仍算访客的一句。
- `503 { error: "ASSISTANT_UNAVAILABLE" }`：没配 `DEEPSEEK_API_KEY`（不计次数）、缺 `IP_HASH_SECRET`（不计次数）、DeepSeek 返回错误（含 402 余额不足）、网络错误、超时（见下）。网站其他功能不受影响。
- `400 { error: "VALIDATION", message, fields }`：请求体不对（注意：这里是 400，其他顾客接口是 422）。
- `403 { error: "FORBIDDEN_ORIGIN" }`：`Origin` 不对。

流程：校验 → 有 key → 计数（在调用 DeepSeek 之前，原子加一）→ 把所有消息里像微信号/电话/邮箱/地址的内容换成 `***` → 调用 `${DEEPSEEK_BASE_URL}/chat/completions`（`fetch`，非流式，`tools` + `tool_choice: "auto"`，`temperature 0.3`，`max_tokens 250`）→ 最多 3 次模型调用：最多 2 轮工具调用，第 3 次 `tool_choice: "none"` 必须直接回答。

时间预算（Netlify 函数 10 秒就会被杀）：从请求到达开始整个请求 8.5 秒（数据库读取也算在内）；每次模型调用最多 `min(剩余, 4.5 秒)`；剩余不足 1.5 秒就不再发起调用。超时或 DeepSeek 出错时：如果已经有通过校验的建议卡片 → `200 { reply: copy.assistantApi.suggestionReply, suggestion, remaining }`；否则 `503 ASSISTANT_UNAVAILABLE`。

订单卡（D191）：`fulfillment` 可省略；提供时只接受 `PICKUP` / `DELIVERY`，按该方式检查日期名额并计算价格；省略时沿用请求的方式（默认自取），响应中不包含该字段。卡片只是建议，不占名额、不创建订单。顾客核对商品、日期、自取/配送并**只在卡片上**填写微信号后，亲自点击「确认下单」，由客户端调用现有 `POST /api/orders`（服务端校验、锁名额、定价、幂等不变）。AI 没有下单工具，不接收卡片上的微信号，D118 聊天脱敏不变。

系统提示（`prompt.ts`）：小小🐰 的身份和规则、今天日期、接单开关、截止时间、自提说明、运费和免运费门槛、每单每种上限、菜单（名字、价格、组合价、提前天数、可取货的星期、简介）、顾客纸袋和取货方式。没有店主微信号、克数、名额。

工具（全部只读，只返回公开数据；没有任何读订单的工具；参数用 Zod 校验，错了返回 `{ error }` 让模型改）：

| 工具 | 参数 | 返回 |
|---|---|---|
| `get_menu` | — | 商品（短 id `p1…`、名字、价格、组合价、状态、提前天数、可取货的日子、简介、`isNew: boolean`）、每种上限、是否接单 |
| `check_date` | `items, date, fulfillment?` | 服务器算的小计（配送时含运费、合计）、这一天的状态（`planCart`；不开放的日子是 `NOT_OFFERED`）、可订时的截止时间、FULL/WEEKDAY 时的办法（REDUCE / SPLIT，只有商品名和件数） |
| `find_dates` | `items, fulfillment?` | 最近 ≤ 5 个 AVAILABLE 的日子和截止时间 |
| `propose_cart` | `items, date?, note, fulfillment?` | 校验（商品存在且在售、每种 ≤ `maxQtyPerItem`、日期填了就必须 AVAILABLE）后成为响应里的 `suggestion`，并返回服务器算的小计（配送时含运费、合计） |

`items` 里的 `product` 是 `get_menu` 的短 id（也接受商品 id 或完整商品名），同一商品会合并。

## 3. 店主接口（`/api/admin/**`，需要登录）

**认证**：httpOnly、Secure、SameSite=Lax 的 session cookie。所有非 GET 请求检查 `Origin` 头必须是本站，防跨站请求伪造。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/admin/login` | `{ username, password }`；失败统一提示"用户名或密码错误"；连续 5 次失败锁 15 分钟 |
| POST | `/api/admin/logout` | |
| POST | `/api/admin/password-reset/request` | 无参数；把重置链接发到环境变量 `ADMIN_EMAIL` |
| POST | `/api/admin/password-reset/confirm` | `{ token, newPassword }`（至少 10 位）；成功后其他所有登录失效 |
| GET | `/api/admin/dashboard` | 接单开关、今天和明天各状态的订单数、未确认提醒、未来 14 天的名额概况 |
| POST | `/api/admin/ordering` | `{ enabled }` |
| GET | `/api/admin/orders` | 筛选：`date`（日期或 `all`）、`from`、`to`、`status`（可多选）、`fulfillment`、`paid`、`productId`、`q`（订单号或微信号）；`cursor` 翻页，见下 |
| GET | `/api/admin/orders/{id}` | 完整信息 + 专属链接 + 操作日志 |
| POST | `/api/admin/orders` | 代客下单：`{ items, pickupDate, fulfillment, wechatId, note, override?, reason? }`，从 `CONFIRMED` 开始 |
| PATCH | `/api/admin/orders/{id}` | 改单：上面任意字段 + `expectedUpdatedAt`；超限时返回 `OVER_LIMIT` |
| POST | `/api/admin/orders/{id}/status` | `{ to, reason?, expectedUpdatedAt }`；只能往前走；`REJECTED`、`CANCELLED` 必须写原因 |
| POST | `/api/admin/orders/{id}/correct-status` | `{ to, reason }`：点错时往回改，必须写原因 |
| POST | `/api/admin/orders/{id}/payment` | `{ paid, method? }` |
| GET | `/api/admin/calendar?from=&to=` | 每天：是否开放、各项上限、已用量、超限标记、订单数和生产汇总 `production`（D138，见下） |
| PUT | `/api/admin/dates/{date}` | `{ isOpen, doughLimitG, deliveryEnabled, deliveryLimit, productLimits: { productId: n }, note }`；把上限调到低于已用量时返回警告，要店主确认 |
| PATCH | `/api/admin/products/{id}` | 修改；改了名额相关字段时，返回因此超限的开放日期。`pickupWeekdays`（D115）：0–6 的整数数组、不能重复，存成从小到大，选满 7 天存成 `[]`（= 每天），格式不对 `VALIDATION`；改动写 `product.update` 日志 |
| GET/POST | `/api/admin/products` | 列表 / 新增；每个商品带 `images: [{id, url, sortOrder}]`（封面在前）和 `fieldColor`（`#RRGGBB` 或 null，大小写不限、存成大写，格式不对 `VALIDATION`） |
| POST | `/api/admin/products/{id}/images` | 追加一张照片（D98）。`multipart/form-data`，字段 `file`，一次一张；最大 5 MB，只收 jpg/png/webp（按文件头字节）；第一张就是封面；已有 6 张返回 `VALIDATION`（中文提示）；成功 201 `{ product }`，同步 `imageUrl`，写 `product.update` 日志（before/after 含 `imageUrl` 和 `images`） |
| DELETE | `/api/admin/products/{id}/images/{imageId}` | 删除一张：文件一并删除，后面的往前补，删封面则下一张成为封面；找不到 404 |
| PUT | `/api/admin/products/{id}/images/order` | `{ ids }` 必须正好列出该商品所有照片各一次（最多 6），第一个是封面；对不上返回 409 `STALE`；顺序没变不写日志 |
| POST | `/api/admin/products/{id}/image` | 旧接口（保留）：替换封面（没有照片时就是添加第一张），其余照片不动，旧封面文件删除；返回 `{ product }` |
| DELETE | `/api/admin/products/{id}/image` | 旧接口（保留）：删除封面（没有照片时什么都不做），下一张成为封面 |
| GET/PUT | `/api/admin/settings` | |
| GET | `/api/admin/logs?entityId=&from=&to=` | |
| GET | `/api/admin/ledger?month=YYYY-MM` | 记账月汇总（D87）：`{ month, revenueCents, qty, deliveryFeeCents, receivableCents, byMethod: {WECHAT,ZELLE,VENMO,CASH,OTHER,UNSPECIFIED}, days: [{ date, revenueCents, qty, receivableCents }] }`。口径：按取货日；不含已取消/已拒绝；已付款订单（含运费）和手动记录计入营业额，未付款计入待收；件数只算已付款订单和手动记录里填的商品；已付款但 `paidMethod` 为空的订单算 `UNSPECIFIED`「未注明」（D94），与明确选的「其他」分开；月份格式错误 `VALIDATION` |
| GET | `/api/admin/ledger?from=YYYY-MM-DD&to=YYYY-MM-DD` | 任意日期范围汇总（D190），两端包含、按 Chicago 取货本地日期筛选。返回 `{ from, to, revenueCents, qty, deliveryFeeCents, receivableCents, byMethod: {WECHAT,ZELLE,VENMO,CASH,OTHER,UNSPECIFIED}, days: [{date,revenueCents,qty,receivableCents}], products: [{productId,name,qty,amountCents}] }`。`days` 按日期升序列出范围内每一天（无记录填 0）；商品金额累加已付款订单实际行金额，手动商品只加件数；其他口径与月汇总相同。两日期必须合法、from ≤ to、含首尾最多 366 天，否则 `400 VALIDATION`（含 `fields`）。任一 from/to 参数存在就按范围校验，若同时给 month，范围优先。旧 month 查询及其 422 校验保持不变，仍只列有记录的日期且不增加字段。 |
| GET | `/api/admin/ledger/day?date=YYYY-MM-DD` | 日明细：同样的汇总字段加 `orders`（每单：订单号、微信号、商品、金额、运费、是否已付款、付款方式）、`manual`（手动记录）、`products`（每款件数和金额，金额是各单实际行金额相加，不重新套用套餐价；手动记录里的商品只加件数） |
| POST | `/api/admin/ledger/manual` | 记一笔。`{ date, amountCents（整数 > 0）, note（1–100 字）, paidMethod（WECHAT/ZELLE/VENMO/CASH/OTHER）, items?: [{ productId 或 name（自由填写，≤ 60 字）, qty 1–999 }]（最多 30 行） }`；返回 201 `{ entry }`；写 `manual_income.create` 日志（entity `manual_income`） |
| PATCH | `/api/admin/ledger/manual/{id}` | 修改（字段同上，整条替换，商品行整体替换）；返回 `{ entry }`；日志 `manual_income.update`，记录修改前后的值；找不到 `NOT_FOUND` |
| DELETE | `/api/admin/ledger/manual/{id}` | 删除（连同商品行）；返回 `{ ok: true }`；日志 `manual_income.delete`，记录删除前的值；找不到 `NOT_FOUND` |

**商品单位（D170）**：`GET/POST /api/admin/products` 和 `PATCH /api/admin/products/{id}` 返回的商品包含 `unitLabel`。POST 可省略，默认「个」；PATCH 省略保留当前值。输入必须是字符串，去除首尾空白后 1–4 个 Unicode 字符（支持 1–2 字中文单位或最长 4 字符的短单位），空白、null、非字符串或超长返回 422 `VALIDATION`。修改写入审计日志。仪表盘、日历生产汇总及每日邮件的每条商品记录均包含 `unitLabel`；展示数量和批次余量使用该单位，邮件标题按商品名称及单位分别列出，不将所有独立产能商品合计成布蕾。

**订单列表日期与分页（D137）**：未指定 `date/from/to` 时仍只显示芝加哥当天及以后，按 `pickupDate ASC, seq ASC`。`date=YYYY-MM-DD` 只看该天；`from/to` 是含首尾的日期范围。`date=all` 不设日期上下界（优先于 `from/to`），按 `pickupDate DESC, seq DESC`，其他筛选仍有效。返回 `{ orders, nextCursor, today, products }`；每页最多 50 笔，`nextCursor` 为末笔的 `YYYY-MM-DD:seq`，无下一页时为 `null`。下一页须保留相同筛选；升序取游标之后的较大日期／同日较大序号，全部日期模式取较小日期／同日较小序号。

**日历生产汇总（D138）**：仅店主会话可访问，未登录返回 401；不加到任何顾客接口。返回 `{ independentProducts, days }`，日期范围含首尾，最多 92 天。每个 day 保留 `date/isOpen/hasRow/note/limits/overrides/usage/orderCount/over`，新增：

```ts
production: {
  bread: { productId, name, unitLabel, qty, rounds: { rounds, leftover } | null }[],
  independent: { productId, name, unitLabel, qty, batches: number | null, leftover: number | null }[],
  totalPieces: number,
  orderCount: number,
  unconfirmedCount: number
}
```

`bread/independent` 复用每日汇总的商品排序、当前商品参数和整天合计后的大圆包／批次取整（包含已有订单引用的暂停、下架商品）。`totalPieces` 为订单件数之和，不含取整多出的余量；`orderCount` 与 day 原有订单数相同，排除 `CANCELLED/REJECTED`；`unconfirmedCount` 统计 `NEW + CONTACTED`（D38），与每日汇总邮件一致。关闭日期上已有订单照算；无有效订单返回空行数组、三个计数均为 0。`PUT /api/admin/dates/{date}` 成功也返回此 day 形状。

**`expectedUpdatedAt`**：店主在两个页面里同时改同一笔订单时，后提交的那个返回 `STALE`，提示刷新，不会悄悄覆盖。

**`OVER_LIMIT` 响应例子**：

```json
{ "error": "OVER_LIMIT", "message": "这样会超过上限",
  "violations": [{ "kind": "DOUGH", "date": "2026-10-30", "limit": 1600, "after": 1720, "over": 120 },
                 { "kind": "DELIVERY", "date": "2026-10-30", "limit": 8, "after": 9, "over": 1 }] }
```

`violations` 的 `kind`：`DOUGH`、`PRODUCT`（附 `productId`）、`DELIVERY`、`DELIVERY_DISABLED`、`WEEKDAY`（D115：`{ "kind": "WEEKDAY", "date", "productId", "weekdays": [3] }`，这款商品这天不能取，`weekdays` 是它可以取的星期几）。代客下单、改单、更正状态重新占名额时都会检查。

店主填写原因后，带 `override: true, reason: "…"` 再提交一次。

## 4. 定时任务接口

由 cron-job.org 调用，请求头带 `Authorization: Bearer <CRON_SECRET>`，否则返回 401。

| 路径 | 频率（America/Chicago） | 做什么 |
|---|---|---|
| POST `/api/cron/outbox` | 每 5 分钟 | 发送 `nextAttemptAt ≤ now` 的待发通知；清理过期的频率记录和登录会话、今天以前的小小🐰 计数（`AssistantUsage`）；删除开始于本周一 0:00 之前、一直没完成且从未验分上报的游戏局（已过期；S5 保留已有进度成绩） |
| POST `/api/cron/game-winner` | 每周一 09:00 | 上周（刚结束的那一周）选中的发奖游戏排行榜第一名的邮件（D114，`NOTIFICATIONS.md` 第 6 节）入队，`dedupeKey = game_winner:<上周一>`，入队后立即发送（`send` 同 summary），重复调用只发一次；上周发奖游戏没有算数的局时返回 `{ status: "empty" }`，什么都不发 |
| POST `/api/cron/summary` | 每天 20:05 | 生成生产汇总（`CAPACITY_RULES.md` 第 10 节）并入队，`dedupeKey = summary:<明天日期>`，入队后立即发送（响应里的 `send` 是发送结果，失败的由 outbox 重试），重复调用只发一次 |

三个接口都必须可以安全地重复调用。

## 5. 环境变量

| 名称 | 说明 |
|---|---|
| `DATABASE_URL` | Neon 连接串（带连接池的那个） |
| `DIRECT_URL` | Neon 直连串，给 Prisma 迁移用 |
| `RESEND_API_KEY` | |
| `MAIL_FROM` | 例如 `🐰的大面包 <orders@bunbunnybakes.shop>` |
| `ADMIN_EMAIL` | 店主的通知邮箱（店主本人知道，不写进仓库） |
| `ADMIN_USERNAME`、`ADMIN_INITIAL_PASSWORD` | 只在第一次初始化时用，之后在后台改密码 |
| `SITE_URL` | 例如 `https://bunbunnybakes.shop`，用于邮件链接和 Origin 检查 |
| `CRON_SECRET` | |
| `IP_HASH_SECRET` | |
| `DEEPSEEK_API_KEY` | 小小🐰 用（D117）。不设 = `/api/assistant` 返回 503，其他不受影响。预充值余额就是花费上限 |
| `DEEPSEEK_BASE_URL` | 可选，默认 `https://api.deepseek.com` |
| `ASSISTANT_MODEL` | 可选，默认 `deepseek-chat` |

`.env.example` 进仓库（只有名称，没有值）；`.env` 不进仓库。

### 实时游戏成绩（S5 / D136，BIG、TU、M3）

- `POST /api/game/progress`、`POST /api/game/tu/progress`、`POST /api/game/m3/progress`：统一请求 `{ runId, log }`，`log` 是这一局到目前为止的完整投放／点击与道具／交换记录。返回 `{ score, live }`；从头重放，复用各游戏 finish 的结构、引擎版本、冷却和真实时间检查，不要求游戏已结束，不信任客户端分数。请求体大小上限同对应 finish。
- 每局至少间隔 8 秒；原子占位先于日志解析和重放，失败的验证也占用间隔，提前重试返回 `429`。未知／跨游戏局返回 `404`；过周、版本过期、封禁、非法操作或回退已接受日志返回 `422`。完成的局不再改写，返回已存分数及 `live: false`。
- 客户端游戏进行时每 10 秒上报，退出、`pagehide`、切后台也尝试发送完整日志；结束继续走 finish。失败不打断游戏，下次周期重试；小日志退出使用 fetch keepalive，大于 60 KiB 的日志使用普通 fetch（浏览器后台退出投递为尽力而为）。
- 已完成和未完成局的最后验分共同参与每周排名、历史最高、大厅、后台和冠军邮件。每微信号取最高分，分数相同按完成时刻／最后验分时刻升序，再按局 id 升序。周一芝加哥零点起不再接受旧局更新；已验分的未完成局保留，以最后分数结算，邮件仍按周幂等。
- 三游戏 leaderboard 响应新增 `liveScores: boolean`，`top` 每行新增 `live: boolean`；未完成且最近 30 秒内验分才为 live。大厅响应也有 `liveScores`，各游戏项有 `live`，表示当前榜首是否正在玩。页面可见时每 15 秒刷新；切后台暂停请求。显示小字「● 正在玩」，圆点使用 `c-red`。
- `LIVE_SCORES=off` 为运行时关停开关（未设置时开启，含 dev/test）：progress 在读请求体和访问数据库之前返回 404；客户端收到首次 404 后本次页面会话停止所有游戏上报。榜单返回 `liveScores: false`，只按已完成局排名、不显示 live、不自动刷新。finish 保持可用；已经保存的历史验分数据不删除。
- 四个时间常量统一在 `src/lib/liveScores.ts`；服务端开关在 `src/server/liveScores.ts`。生产部署前只需应用增量迁移 `20261030210000_game_live_scores`。

## 兔兔夹面包（G2/G3，D145）

- `POST /api/game/grab/start`：与 M3 相同的 `{ wechatId, nickname }`，返回
  `{ runId, seed, tiers, expiresAt }`（201、no-store）。种子为 `v1.<随机 hex>`，版本来自
  `GRAB_ENGINE_VERSION`。使用共享配置按 sortOrder 排列的全部非 big 面包档，不截成三种；
  少于 3 种时返回 VALIDATION / `copy.gameApi.grabNotReady`。每局保存完整展示配置，重放只取快照 id。
- `POST /api/game/grab/finish`：`{ runId, launches: number[], endTick: number }`。
  launches 是严格递增的非负整数 tick；`tick = round(at * 60 / 1000)`，客户端不另传 `at`。
  服务端从 tick 推导整数毫秒 `at = round(tick * 1000 / 60)`，保证往返一致。
  `endTick` 表示最后观察时间（即使没有点击，也能重放计时和夹回计分）。所有 tick ≤ 6000，
  最多 `MAX_LAUNCHES = 6000` 条；最多容忍 120 次忙碌时输入，其他 GrabReplayError 均转为 VALIDATION。
  请求体限制 `ceil(MAX_LAUNCHES * (digits(MAX_RUN_TICKS) + 1) * 1.25) + 4096 = 41596` 字节。
  返回与 M3 相同的成绩、个人纪录、周排名和破纪录标记；重复 finish 幂等，以首次成功结果为准。
- `POST /api/game/grab/progress`：`{ runId, log: number[], endTick: number }`。
  与 M3 一样每 10 秒上报完整日志，退出/隐藏时距上次不足 8 秒跳过，finish 总是提交最终完整日志。
  共享 8 秒服务端节流、LIVE_SCORES 开关、日志前缀校验和榜单排序规则；另拒绝 endTick 倒退。
  每次从快照重放；不接收客户端分数。score 没增加时不移动同分排序时间。
- `GET /api/game/grab/leaderboard`：共享 M3 的周榜、历史最高、上周冠军、可选 myBest、live 字段；
  只返回脱敏微信号。榜单打开时每 15 秒刷新，隐藏暂停。

开局/结算分别使用独立 `grab_start_ip:` / `grab_finish_ip:` 限流键；禁止名单、周一到期、
IP 哈希规则与 M3 相同。主动暂停的时间不计入 endTick；有效游玩时间不得超过服务器开局后经过时间
加共享 slack，也不得超过本次重放的 60 秒 + 已送达闹钟奖励 + slack。
后台所有游戏接口支持 `?game=grab`，奖池覆盖支持 `{ game: "GRAB" }`。
`GRAB_PRIZE_FROM_WEEK = "2026-12-07"` 是 **PRE-DEPLOY 占位**，部署前改成实际首周之后的芝加哥周一；
不到日期或不足 3 档时不能抽中或被店主覆盖选中。既有周抽签仍保持稳定。

### RUN — 兔兔跑酷（D146）

- `POST /api/game/run/start`: same `{wechatId,nickname}` validation, bans and IP-hash start rate
  limit as GRAB. Always available; returns `{runId,seed,expiresAt}` with no tiers. Seed embeds
  `RUN_ENGINE_VERSION`; the run expires at the shared weekly reset.
- `POST /api/game/run/finish`: `{runId,inputs:{tick,dir}[],endTick}`. `dir` is `L|R|U|D`, input
  ticks are strictly increasing integers in 0..54,000, at most engine `MAX_INPUTS` (20,000).
  Entries have exactly those two fields. End tick is an integer in 0..54,000 and must equal the
  replay's actual tick. Body byte limit is derived from maximum serialized entries plus 25%
  headroom and 4 KiB. Server replays from scratch and returns the common finish result/crown.
  First finish wins; repeated finish returns the stored result. Wrong-game ids return 404.
- `POST /api/game/run/progress`: `{runId,log:inputs,endTick}`; same body limit, replay, version,
  expiry, ban, prefix/time monotonicity and D136/D143 throttle/tie checks as finish/shared games.
- `GET /api/game/run/leaderboard`: common masked weekly board, optional `wechatId` or
  `x-game-wechat`, personal best, all-time crown and live flags. All successful routes no-store.
- Admin game endpoints accept `?game=run`. RUN joins the shared five-game hub and winner email.
  `RUN_PRIZE_FROM_WEEK` gates prize selection independently of configured bread tiers.

See [RUN_CLIENT.md](RUN_CLIENT.md) for the deployment date placeholder and browser checks.

## E1 面包币后端（D170）

- 六个现有 finish 接口在回放通过后，同一事务保存完成记录、追加游戏奖励，并在 TD 扣除道具。重复 finish 返回已存结果，不重复奖励/扣物品；不足库存返回 `VALIDATION`，整笔完成事务回滚。隐藏/封禁/标记 suspicious 的成绩不发币。
- 奖励公式集中在 `src/domain/economy.ts`，夹在 5–30：RUN 为 `floor(回放距离米/100)`；M3/TD 成功为关数×5、失败为5；BIG 为 `floor(score/500)×5`；TU/GRAB 为 `floor(score/100)×5`。按规范化微信号，六游戏共享 America/Chicago 每日300上限；剩余额度不足时缩减，可为0。
- `POST /api/game/td/start` 新增 `inventory: {bomb, bell, slide}`。目前本分支仅有 E1 的 `countItemUses(inputs)` stub，实际 item 输入仍由旧回放拒绝，需 D9 合入才能游戏内使用。
- `GET /api/o/{viewToken}` 新增 `coinsOnPickup`（商品小计美元向下取整×10，不含配送费；取消/拒绝为0）。这只是提示，奖励只能由现有 owner 状态接口完成订单时产生。
- Owner 正常完成/更正完成与 AuditLog、币流水在同一订单事务。撤销完成追加负流水（允许负余额）；再次完成恢复原始奖励，不重复累加。取消或未取货状态不发奖励；outbox/email 无变动。
- `GET /api/shop?wechatId=`: public self-reported game identity (trimmed, case-insensitive), no ownership verification or viewToken (owner Q11=A accepts impersonation risk). Returns only `{balance, inventory, catalog}` for that identity; no per-order awards, amounts, timestamps, WeChat ids, order ids or tokens. No-store.
- `POST /api/shop/buy {wechatId,item,qty}`: same identity policy, JSON ≤4096 characters, item bomb/bell/slide, integer qty 1–100. Returns only `{balance,inventory,catalog}` with the same privacy restrictions as GET; insufficient coins/invalid input is `VALIDATION`. Wallet lock, negative PURCHASE ledger, inventory increment and `shop.purchase` CUSTOMER AuditLog (item/qty/cost/normalized identity) commit together. Each POST is a new purchase.
- Both routes reuse the game hourly rate limiter with separate per-IP-hash and normalized-WeChat buckets: GET 120/hour each; buy 30/hour each. Rejected business requests consume allowance; `RATE_LIMITED` returns 429. Missing IP hash secret fails closed. No raw IP storage.

## F1 — flavour API contract (D175; frontend handoff)

`GET /api/menu` always adds `flavors: [{id, name, priceCents, bundlePriceCents}]` and `priceFromCents` to each
product. Flavours are active only, ordered by `sort ASC, id ASC`. The from-price is the minimum
active flavour price, falling back to the product's `unitPriceCents` when there are none.
F2 flavour lines use their own bundlePriceCents with the product bundleSize (null means no bundle); product bundle pricing does not apply to flavour lines.
Products without active flavours retain their original pricing and bundles.

`POST /api/availability` (the existing cart quote/date endpoint), `POST /api/orders`, admin
create and admin PATCH accept `{productId, flavorId?: string | null, qty}` per item.
Duplicates merge only by product + flavour. All flavours together count towards the product's
per-order limit and daily capacity, including rounding the whole day's total for round products.
Client prices, totals and names are ignored. Missing selection on a flavoured product returns
400 `FLAVOR_REQUIRED`; unknown, inactive or wrong-product flavour returns 400 `FLAVOR_UNAVAILABLE`.
Admin override cannot bypass flavour validation.

Admin edits retain DB price/name snapshots for the same product + flavour (D45); a new flavour
uses current DB pricing and must be active. An existing product + flavour line may retain an
inactive flavour; ownership is still validated and its stored price/name snapshots are retained.
Omitting `items` preserves historical lines, including inactive flavours, for metadata-only edits.
An existing null-flavour line can be retained by explicitly sending `flavorId: null` on that
product; omission does not grant the legacy exemption. New orders have no legacy exemption.
For products with no active flavours, omission/null retains the ordinary product pricing flow.

`GET /api/o/{viewToken}` items add `flavorName: string | null` from the snapshot. Admin order
detail items add `flavorId`, `flavorName`, and `flavorLabel: string | null`; `flavorLabel` equals
the flavour-name snapshot and is null when `flavorName` is null (D185). Admin list `itemsSummary`
uses `商品名×数量` for null flavours and `商品名（口味）×数量` otherwise. Summary/email flavour
breakdowns list named flavours, then combine null-flavour quantities as `其他 N个` (keeping the
caller’s unit); ordinary unflavoured order lines use the plain product name.
Availability REDUCE/SPLIT `remove/here/rest` retain `flavorId`; apply changes by product + flavour,
keeping original cart order. Assistant cart/tool items also accept flavorId, and get_menu exposes
flavours; a proposal cannot omit a required flavour.

### Admin flavour management

All routes require the admin session; writes check Origin and invalidate the menu cache.
Changes and AuditLog rows commit together. Actions: `product.flavor.create/update/reorder`,
entityType `Product`, entityId the product ID, with before/after snapshots. No hard-delete API:
use `active: false`; DB foreign keys prevent deleting a flavour referenced by an order.

| Method | Path | Contract |
|---|---|---|
| GET | `/api/admin/products` | Each product includes all flavours, including inactive, with id/productId/name/priceCents/active/sort/createdAt/updatedAt |
| POST | `/api/admin/products/{id}/flavors` | `{name, priceCents, active?, sort?}`; active defaults true, sort defaults to append; 201 `{product}` with complete flavours |
| PATCH | `/api/admin/products/{id}/flavors/{flavorId}` | `{name?, priceCents?, active?, sort?}`; 200 `{product, overLimitDates}`; unknown/wrong-product ID returns 404 |
| PUT | `/api/admin/products/{id}/flavors/order` | `{ids: string[]}` must contain every flavour (including inactive), exactly once; mismatch 409 STALE; 200 `{product}`; unchanged order writes no audit |
| GET | `/api/admin/order-form` | Products include flavours with id/name/priceCents/active/sort; picker permits active selections; historical names come from order snapshots |

Name is trimmed, 1–12 Unicode code points. priceCents is an integer 0–1,000,000;
sort is an integer -1,000,000 through 1,000,000. Invalid bodies return 422 VALIDATION.
A flavour cannot change productId.

### Production and nightly summaries

Calendar `production.bread/independent`, dashboard bread/tonightBrulee, and daily-summary
bread/tonight/tomorrowNight product lines add `flavors` when the product has flavour definitions
or flavour history: `[{flavorId: string | null, flavorName: string | null, qty: number}]`.
Names are snapshots; null gets the legacy display label. Product qty/rounds/batches/leftover
remain based on the combined product total. Render each flavour's quantity followed by the
product total; see the Chinese example and picker requirements in PAGES.md.
No Product.unitLabel exists in this worktree. The text formatter accepts an optional unit string
for the caller's unit context without introducing a new product field.


### 商品新品标记（N1 / D179）

- `POST /api/admin/products`：原有创建字段之外接受 `isNew?: boolean`，返回 `201 { product }`。
- `PATCH /api/admin/products/{id}`：原有修改字段之外接受 `isNew?: boolean`，返回 `200 { product, overLimitDates }`。
- `isNew: true` 将 `newUntil` 设为服务器本次请求时间 + `7 × 24 × 60 × 60 × 1000` 毫秒，再次传 true 重新计时；false 清空为 null；省略时更新保持原值、创建默认为 null。不按芝加哥日历天计算。
- `GET /api/admin/products` 返回 `200 { products }`；列表、创建及修改返回的商品均含 `newUntil: string | null`（UTC ISO 8601，例如 `2026-11-09T12:00:00.000Z`）。后台商品不额外返回 `isNew`。输入不接受 `newUntil`，`isNew` 只接受 boolean（null、字符串、数字均 `422 VALIDATION`）。
- 标记写入与既有 `product.create` / `product.update` AuditLog 在同一事务；创建 after、修改 before/after 均含 `newUntil`。自动到期只影响读取结果，不写数据库或日志。
- 客户菜单和助手 `get_menu` 只返回 `isNew`，不返回 `newUntil`；前端负责后台开关及客户特效（Claude）。

## F2 — exact additive API contract (D180)

All existing response properties remain unchanged. The JSON below defines the new
nested objects/fields; `productId`/`flavorId` values are UUID strings. Currency is
integer cents. No customer response contains dailyLimit, override, limit or used.

### Flavour management and product responses

`POST /api/admin/products/{id}/flavors` accepts:

```json
{"name":"抹茶","priceCents":450,"active":true,"sort":0,"dailyLimit":12,"bundlePriceCents":1600}
```

Only name and priceCents are required. Both new fields default to null.
`PATCH /api/admin/products/{id}/flavors/{flavorId}` accepts any subset of those
fields, including `{ "dailyLimit": null, "bundlePriceCents": null }` to clear.
Omitted fields retain current values. Limit: integer 0–1,000,000 or null; bundle:
integer 1–1,000,000 or null; invalid values return 422 VALIDATION.
A non-null flavour bundle price requires the product's bundleSize >= 2
(422 VALIDATION, fields.bundlePriceCents). Setting a product's bundleSize < 2
while any flavour (including inactive) has a bundle price returns 422 VALIDATION,
fields.bundleSize.

POST returns 201 `{ "product": Product }`, PATCH returns 200
`{ "product": Product, "overLimitDates": [{ "date": "2026-11-04", "kinds": ["FLAVOR"] }] }`.
When dailyLimit is lowered (including null/unlimited to a finite limit), warnings
list open dates from today in Chicago onward with occupying flavour usage > the
new limit and no per-date override for that flavour, sorted by date. Existing
over-limit dates are included if still over the lowered limit. Equal usage does
not warn; unchanged, raised, or cleared limits return an empty array. The update
still succeeds. Every `Product.flavors[]` object now has exactly:

```json
{"id":"<flavorId>","productId":"<productId>","name":"抹茶","priceCents":450,"dailyLimit":12,"bundlePriceCents":1600,"active":true,"sort":0,"createdAt":"2026-11-02T18:00:00.000Z","updatedAt":"2026-11-02T18:00:00.000Z"}
```

These same extra fields appear wherever the existing admin Product response is
returned: GET `/api/admin/products` (`{products:[Product]}`), POST
`/api/admin/products` (`{product:Product}`, new product has `flavors:[]`), PATCH
`/api/admin/products/{id}` (`{product:Product,overLimitDates:[...]}`), and PUT
`/api/admin/products/{id}/flavors/order` (`{product:Product}`). Requests for those
endpoints are unchanged. The same nested flavour additions also appear in these
existing Product-returning endpoints (no request changes):

| Method/path | Request | Response |
|---|---|---|
| POST `/api/admin/products/reorder` | `{ "ids": ["<productId>"] }` | 200 `{ "products": [Product] }` |
| POST `/api/admin/products/{id}/image` | multipart `file` | 200 `{ "product": Product }` |
| DELETE `/api/admin/products/{id}/image` | no body | 200 `{ "product": Product }` |
| POST `/api/admin/products/{id}/images` | multipart `file` | 201 `{ "product": Product }` |
| DELETE `/api/admin/products/{id}/images/{imageId}` | no body | 200 `{ "product": Product }` |
| PUT `/api/admin/products/{id}/images/order` | `{ "ids": ["<imageId>"] }` | 200 `{ "product": Product }` |

 Flavour mutations audit both new fields through the
existing `product.flavor.create/update/reorder` actions.

GET `/api/admin/order-form` keeps `{products,dates,fees}`; each
`products[].flavors[]` is now:

```json
{"id":"<flavorId>","name":"抹茶","priceCents":450,"bundlePriceCents":1600,"dailyLimit":12,"active":true,"sort":0}
```

### Owner calendar and per-date overrides

GET `/api/admin/calendar?from=2026-11-04&to=2026-11-04` keeps
`{independentProducts,days}`. Each `days[]` adds `flavors` (all flavours, including
inactive, ordered within product by sort/id):

```json
{"flavors":[{"id":"<flavorId>","productId":"<productId>","name":"抹茶","active":true,"limit":8,"used":5,"override":8}]}
```

`limit` is override ?? dailyLimit ?? null; null means unlimited. `used` counts
occupying orders only, on this pickup date. `override` is null if no override row.
The existing `usage`, `limits`, `overrides`, `production` and `over` shapes remain
unchanged; use `flavors[].used > flavors[].limit` (when non-null) for flavour warnings.

PUT `/api/admin/dates/{date}` accepts the existing complete date request plus an
optional flavour override map:

```json
{"isOpen":true,"doughLimitG":1600,"deliveryEnabled":true,"deliveryLimit":8,"productLimits":{},"flavorLimits":{"<flavorId>":8},"note":null,"confirm":false}
```

Map values are integers 0–1,000,000 or null. Set zero to block that flavour; send
`{"<flavorId>":null}` to delete the override. Omitted map/keys preserve overrides.
Unknown flavour IDs return 422 VALIDATION with `fields["flavorLimits.<id>"]`.
Success: 200 CalendarDay directly (same object as GET `days[]`, including flavors).
Below-usage changes return 409 without writing:

```json
{"error":"OVER_LIMIT","message":"<existing calendar warning message>","warnings":[{"kind":"BELOW_USAGE","what":"FLAVOR","flavorId":"<flavorId>","limit":3,"used":5}]}
```

Resend with `confirm:true` to apply. Existing warnings can coexist. Audit
`date.update` before/after adds `flavorLimits:{"<flavorId>":8}` containing only
stored overrides; confirmed warnings are recorded in the audit reason.

### Customer menu, quote, availability, and order failure

GET `/api/menu` keeps its existing envelope. Each `products[].flavors[]` is exactly:

```json
{"id":"<flavorId>","name":"抹茶","priceCents":450,"bundlePriceCents":1600}
```

Only active flavours appear. Null bundle means unit-only pricing; size comes from
`products[].bundleSize`. The assistant get_menu tool uses the same public shape,
and its cart quote shares the same server pricing helper.

POST `/api/availability` request is unchanged:

```json
{"items":[{"productId":"<productId>","flavorId":"<flavorId>","qty":5}],"fulfillment":"PICKUP"}
```

Example complete response (size 4, bundle 1600, unit 450):

```json
{"orderingEnabled":true,"pricing":{"subtotalCents":2050,"deliveryFeeCents":0,"totalCents":2050,"freeDeliveryGapCents":450},"cartProblems":[],"dates":[{"date":"2026-11-04","state":"AVAILABLE","soldOutFlavorIds":[],"cutoffAt":"2026-11-04T02:00:00.000Z","cutoffLabel":"11/03 周二 20:00 截止"}]}
```

Every offered date has `soldOutFlavorIds:string[]`, including CUTOFF, WEEKDAY,
FULL and DELIVERY_FULL dates. It is independent of the submitted cart: each active
flavour whose next piece fails flavour or product/dough capacity is included.
Non-AVAILABLE entries contain only `date,state,soldOutFlavorIds` plus `hints` when
present; existing REDUCE/SPLIT hint shapes are unchanged. Sold-out flags are advisory;
submissions recheck inside the transaction. The assistant's date checks use the same
capacity rules, without exposing internal quantities.

POST `/api/orders` request and success shapes are unchanged. New HTTP 409 error:

```json
{"error":"FLAVOR_FULL","message":"这一天的预订名额已经满啦，可以选择下一个有空位的日期～","productId":"<productId>","flavorId":"<flavorId>"}
```

No limit, used, after, over or suggestion field is included for this error. This
reuses the existing FULL message; UI can map FLAVOR_FULL and the IDs to flavour-specific
copy. If both flavour and product constraints fail, FLAVOR_FULL takes precedence.

Owner create (`POST /api/admin/orders`), edit (`PATCH /api/admin/orders/{id}`), and
status restore (`POST /api/admin/orders/{id}/correct-status`) requests/success shapes
are unchanged. Their existing 409 OVER_LIMIT response may now contain a flavour
violation, represented compatibly as PRODUCT with an additional flavorId:

```json
{"error":"OVER_LIMIT","message":"<existing over-limit message>","violations":[{"kind":"PRODUCT","date":"2026-11-04","productId":"<productId>","flavorId":"<flavorId>","limit":3,"after":4,"over":1}]}
```

A PRODUCT violation without flavorId still denotes the product limit. Existing
`override:true` plus a nonblank `reason` permits either kind and writes
`order.override` with the complete violations. No customer edit API exists in this
branch; cancellation and unchanged snapshot/notification shapes remain as before.


Ledger UI helpers (`src/domain/ledger.ts`, D190): `rangeSummary(from,to,orders,manual)` returns `RangeSummary`; `rangeDayCount(from,to)` validates and returns the inclusive 1–366 day count; `weekBounds(date)` returns `{from,to}` for Monday–Sunday; `shiftRange(from,to,deltaDays)` returns `{from,to}` shifted by an integer number of calendar days. Dates are Chicago `YYYY-MM-DD` strings; calendar arithmetic is independent of DST and the host timezone. `monthBounds`, `shiftMonth`, and the legacy `monthSummary` remain available; month accounting delegates to the range calculation.

## 拼单与现货接口（D192–D194，owner 11/08）

迁移与后端实现：`20261108000000_group_stock`。本节为 UI 接入契约；页面/组件由 Claude 实现。

### 商品、口味与下单

- 商品创建/PATCH 新字段：`saleMode: "NORMAL"|"GROUP"`（创建默认 NORMAL），`groupMin: number|null`。
  GROUP 需 `capacityMode:"INDEPENDENT"`、`batchYield>=groupMin>=1`、dailyLimit（所有口味合计只数）。
  每只门槛按店主采用 4 配置。NORMAL→GROUP 自动确认旧未来池，返回原有 `overLimitDates`；不拒绝旧超限订单。
- 口味创建/PATCH：`pickupWeekdays: number[]`，省略保留/创建空，空继承商品星期；非空必须为商品星期子集。
  菜单口味在有轮换时附带 pickupWeekdays（省略等于空）。商品收窄星期时也验证全部已有口味。
- `GET /api/menu` 仅 GROUP 商品提供 `saleMode, groupMin, batchYield`，无内部限额。
- `POST /api/orders`、`POST /api/admin/orders`、`PATCH /api/admin/orders/{id}` 的 items 行新增：
  `{productId, flavorId?, qty, ifNotFormed?:"CONTACT"|"CANCEL"|null, stockLotId?:uuid|null}`。
  新 GROUP 预订行省略 ifNotFormed 默认 CONTACT；NORMAL/现货保存 null；旧行的 null 保持合法。
  同产品/口味不同 stockLotId 各自一行；现货和预订分别定价、不跨行凑套餐。
  现货 lot 必须匹配日期、商品、口味；售完 `FULL`，过期/关闭 `CUTOFF_PASSED`，错配 `VALIDATION`。
  现货上限不可由 admin override 绕过。预订 CUTOFF 仍优先于 WEEKDAY/产能；后台预订仍可覆盖限额但需原因。
- `GET /api/o/{token}` 拼单行附带 `poolStatus:"OPEN"|"FORMED"|"CONFIRMED"|"FAILED"`、`ifNotFormed`、`willBake:boolean`；
  现货行仅附带 stock:true，不返回 stockLotId。后台订单详情亦提供非空 ifNotFormed / stockLotId，供编辑保留。

### 公开查询

`GET /api/group-pools?productId={uuid}`（可省略 productId）：今天至未来 60 天开放日期、在售拼单商品/有效口味，
按商品及口味星期过滤。`Cache-Control:no-store`，无客户、订单数、决定备注或订单列表。

```json
{"pools":[{"date":"2026-11-13","productId":"uuid","flavorId":"uuid-or-null","pieces":7,"min":4,"cakes":2,"fullCakes":1,"last":1,"spare":5,"status":"OPEN","needMore":3}]}
```

`GET /api/stock-lots`：今天至未来 60 天，开放日、在售商品、未关闭/未过期且剩余>0 的 lots。

```json
{"lots":[{"lotId":"uuid","productId":"uuid","flavorId":null,"date":"2026-11-13","left":2,"sellUntil":"2026-11-13T18:00:00.000Z"}]}
```

`POST /api/availability` 输入 items 也支持 stockLotId；日期条目附带：

- `groupPools`：仅购物车里的预订拼单商品/口味，字段 `{productId,flavorId,pieces,min,cakes,fullCakes,last,spare,formed,status,needMore}`。
- `stockLots`：该日公开 lots，与上面相同形状。
- 无池/无现货时可省略，原有日期字段保持不变。只有带现货的购物车才展示今天；纯现货使用最早 lot.sellUntil 作 cutoffAt。
- 拼单/现货不返回旧的减量/拆单提示（该搜索以普通件数为假设）；日期状态、soldOutFlavorIds、服务端定价继续可用。

### 后台池决定

所有后台接口沿用 session + Origin 校验。查询范围首尾包含、最多相差 366 天。

- `GET /api/admin/group-pools?from=YYYY-MM-DD&to=YYYY-MM-DD&productId={uuid?}` → `{pools:[...]}`。
  每池 `{date,productId,flavorId,id|null,decision,minOverride,pieces,min,cakes,fullCakes,last,spare,formed,status,needMore,orderCount}`，包含零进度配置池。
- `POST /api/admin/group-pools` body：
  `{date,productId,flavorId?:uuid|null,action:"confirm"|"fail"|"reopen"|"minimum",minOverride?:number|null,note?:string|null}`。
  `minimum` 必须提供 minOverride（null=清除），有效值 1..batchYield。CONFIRMED 不因改门槛倒退；
  显式 reopen 可回 OPEN。返回 `{pool:同上}`。所有操作写 AuditLog；不修改任何订单。

### 后台现货

- `GET /api/admin/stock-lots?from=...&to=...` → `{lots:[...]}`，包含关闭/过期 lot，额外有 id、qty、sold、closed、madeAt、note、createdAt、groupPoolId。
- `POST /api/admin/stock-lots`：`{date,productId,flavorId?,qty,madeAt?:ISO|null,sellUntil?:ISO,note?:string|null}`，
  返回 201 `{lot:StockLot}`。sellUntil 省略 = date 当天 Chicago 12:00（DST 自动换算）。
- `PATCH /api/admin/stock-lots/{id}`：`{qty?,closed?,madeAt?,sellUntil?,note?}` → `{lot:StockLot}`。
  qty 不能低于有效已售；来源为池的 lot 不允许增量/重新打开。日期/商品/口味不接受修改。
- `DELETE /api/admin/stock-lots/{id}`：软关闭，等价 PATCH `{closed:true}`，保留全部历史。
- `POST /api/admin/group-pools/convert-spare`：`{date,productId,flavorId?,madeAt?,sellUntil?,note?}` → 201 `{lot:StockLot}`。
  必须 FORMED/CONFIRMED，qty 服务器计算；同池已有未关闭 lot 时 VALIDATION，扣除历史已售后无余块时 FULL。
  关闭后允许再次转换，不能把同一块重复卖给预订和现货。

修改、取消、恢复订单的库存/池进度均立即按有效订单推导。所有写入共享 OpenDate FOR UPDATE；
公开查询只是展示，提交时在锁内重新检查。D191 的小小订单卡仍须顾客亲自确认并选择拼单失败处理方式。

#### Round 1 response and input compatibility

- Menu exposes saleMode/groupMin/batchYield only on GROUP products; NORMAL omits all three.
- Public/admin pools and availability.groupPools include fullCakes and last. pieces remains preorder-only; production progress includes converted-lot reservations.
- Customer GROUP order lines add willBake:boolean (FIFO rule in CAPACITY_RULES). Stock lines return stock:true instead of stockLotId. Admin details retain lot IDs.
- Admin edits preserve omitted stockLotId/ifNotFormed for the same product/flavour; explicit null clears. Ambiguous multiple old lines require explicit stockLotId or null. New GROUP lines default to CONTACT.
- Same-day mixed carts return CUTOFF in availability; FAILED pool decisions return FULL even for empty pools. Conversion confirms and audits the pool; fail/reopen with sold converted inventory returns VALIDATION.

## Thanksgiving draw backend (D196–D198)

All draw responses are private/no-store on public endpoints. Public POSTs require JSON and
same-origin policy; independent hash-IP limits per 10 minutes (spin 10, lookup 60, quote 120). Errors follow existing envelopes;
unavailable/invalid/unknown/used draw code or invalid coupon returns generic VALIDATION.

| Method/path | Body / response |
|---|---|
| GET `/api/draw` | `{active,endAt,prizes:[{slot,label,kind}]}`; no weights/caps/remaining |
| POST `/api/draw/spin` | `{code,wechatId}` → `{slot,label,kind,coupon:{code,expiresAt}}` |
| POST `/api/draw/coupons` | `{codes:string[1..20],wechatId}` → `{coupons:[{code,label,kind,thresholdCents,amountCents,productId,flavorId,qty,expiresAt,status}]}`; unmatched rows omitted |
| POST `/api/draw/quote` | `{couponCode,wechatId,pickupDate,fulfillment,items,giftFlavorId?}` → `{valid:true,subtotalCents,deliveryFeeCents,discountCents,totalCents,missingCents,pickupEndDate,gift,capacityAvailable}`; no redemption |
| GET `/api/admin/draw` | `{campaign,prizes}` including settings, weights/caps/counts |
| PATCH `/api/admin/draw` | full `{enabled,startAt,endAt,couponEndAt}` ISO timestamps → campaign |
| POST `/api/admin/draw/prizes` | full prize fields below → prize |
| PATCH `/api/admin/draw/prizes/:id` | full prize fields → prize; sort changes wheel order |
| PATCH `/api/admin/draw/prizes/order` | `{ids:string[]}` containing every stored prize id once → `{ids}`; atomic reordering |
| DELETE `/api/admin/draw/prizes/:id` | `{ok:true}`; awarded prizes archive (inactive) to retain provenance |
| POST `/api/admin/draw/codes` | `{count:1..1000}` → `{codes:string[]}`; copy immediately |
| GET `/api/admin/draw/codes?source=OWNER&used=false&cursor=…` | `{codes:[{id,source,orderId,usedAt,createdAt}]}`; 100/page, next cursor = last id; tokens omitted |
| GET `/api/admin/draw/coupons?cursor=…` | `{coupons:[…]}`; spin records with drawCodeId/prizeId, normalized identity, redemption status/order; 100/page |
| POST `/api/admin/draw/coupons/:id/void` | `{}` → `{ok:true}`; redeemed coupons reject |

Prize body: `{label,kind:"COUPON"|"GIFT",thresholdCents?:0,amountCents?:0,
productId?:null,flavorId?:null,qty?:1,weight:1..1000000,cap:number|null,sort:0..7,active}`.
COUPON requires positive amount/no product; active GIFT requires product/zero amount.
Cap cannot be lowered below already awarded. Up to eight stored prize slots. Missing seed gift
products remain inactive, so visible wheel may initially contain only five slots; configure gift
products before showing the intended eight-slot wheel. Stable slot indices follow sort then id.

Order integration:

- `POST /api/orders` additionally accepts `couponCode?`, `giftFlavorId?`. D199: admin create does not accept coupons. Never send gifts inside `items`; server appends them after pricing paid items.
- `POST /api/availability` accepts those fields plus `wechatId,pickupDate` when couponCode is
  supplied. Adds `couponPreview` (quote shape) and pricing.discountCents; dates include gift
  capacity when threshold is met; dates after pickupEndDate are omitted. Paid-cart quantity limits exclude the server-owned gift; gift split/reduce hints are omitted. Quote is display-only; create always recomputes under lock.
- Customer order view adds `discountCents`, `drawCode:string|null`, `drawUsed:boolean`.
  Gifts have 赠品 in name and lineTotalCents 0. Admin detail/status summary add discountCents.
- Admin edit `items` contains paid lines only. Existing gift is retained/revalidated by backend;
  invalid coupon removes discount and gift, returns coupon, and writes order.coupon.remove audit.
- Ledger range/month/day adds discountCents (paid effective orders only); totals remain net.
  Email has a separate 优惠 line; gift lines remain separate from bought food.

#### Draw review round 1

Availability only quotes when both couponCode and pickupDate are supplied. Its couponPreview is
null without a quote, `{valid:true,...quoteFields}` on success, or `{valid:false,reason:ErrorCode}`
for coupon AppErrors; invalid coupons leave normal availability/pricing intact. Rate-limit errors
remain HTTP 429. Per-IP-hash 10-minute buckets are independent: spin 10, lookup 60, quote 120,
availability with couponCode 120 (including requests without pickupDate).

## 一单多天取货（D200，owner 12/01；UI 接入契约）

现有单日请求/响应保持不变；单日响应 **省略 parts**，数据库 groupId 为 null。小小仍使用单日形状。

### 创建

`POST /api/orders` 新增替代形状（不要同时发送单日 items/pickupDate）：

```json
{"parts":[{"pickupDate":"2026-12-08","items":[{"productId":"<uuid>","qty":2}]},{"pickupDate":"2026-12-10","items":[{"productId":"<uuid>","qty":4}]}],"fulfillment":"PICKUP","wechatId":"wx","note":"","couponCode":"<optional>","giftFlavorId":null,"idempotencyKey":"<uuid-v4>","website":""}
```

parts 2–4 个、日期不同、每部分 items 非空；行支持原有 flavorId/stockLotId/ifNotFormed。
多日 idempotencyKey 必填；同一键重试返回原组（200），首次创建 201：

```json
{"orderNo":"1208-001","viewToken":"<earliest-token>","url":"/o/<earliest-token>","parts":[{"pickupDate":"2026-12-08","orderNo":"1208-001"},{"pickupDate":"2026-12-10","orderNo":"1210-001"}]}
```

最早部分按 pickupDate、seq 升序决定，与客户端提交顺序无关。所有金额服务端计算，逐日运费/免运门槛。
任一天失败全组回滚；HTTP 状态及 error 保持原码，服务层 `extra.pickupDate` 在 JSON 中展开为顶层 pickupDate：
`{"error":"FULL","message":"…","pickupDate":"2026-12-10"}`。

`POST /api/admin/orders` 接受相同多日形状；每个 parts 元素可加 `override:true,reason:"…"`，
超限原因只对该部分生效。后台不接受 couponCode/giftFlavorId（D199）。创建为 CONFIRMED，不发抽奖码。
多日响应在上述公共字段之外保留原有 `id`、`viewUrl`。创建入队一封含全部部分的 NEW_ORDER。

### 券报价 / 可用性

`POST /api/draw/quote` 接受上述 parts + fulfillment/wechatId/couponCode/giftFlavorId（无需幂等键）。
返回现有报价字段，金额和 missingCents 按整组；新增 `partDate` 为优惠承载日期。
COUPON 选最大商品小计部分、同额取最早；GIFT 选最早。capacityAvailable 检查承载部分含赠品的容量。
折扣沿用 `min(券金额,承载部分小计)`；门槛使用整组商品小计，不含运费/赠品。

`POST /api/availability` 也接受 parts + fulfillment，可选 couponCode/wechatId/giftFlavorId。
多日返回：

```json
{"couponPreview":null,"orderingEnabled":true,"pricing":{"subtotalCents":1397,"deliveryFeeCents":1000,"discountCents":0,"totalCents":2397},"parts":[{"pickupDate":"2026-12-08","state":"AVAILABLE","cutoffAt":"<ISO>","cutoffLabel":"…","cartProblems":[],"pricing":{"subtotalCents":498,"deliveryFeeCents":500,"discountCents":0,"totalCents":998,"freeDeliveryGapCents":2002,"lines":[]}}]}
```

示例只列一个部分，实际逐一返回所有请求部分。每部分 pricing 保留 priceCart 的逐行金额；
state 为原可用性状态或 DATE_CLOSED；只有 AVAILABLE 提供 cutoffAt/cutoffLabel。
couponPreview 为原报价形状加 partDate，或 `{valid:false,reason}`，无券为 null。报价不保留名额。

### 客户视图 / 取消

`GET /api/o/{token}`：组内任何 token 均返回同一个组视图，顶层 orderNo 是最早部分；
顶层 totalCents/subtotalCents/deliveryFeeCents/discountCents、coinsOnPickup 合计有效（非取消/拒绝）部分，canCancel 表示至少一部分可取消。
cancelDeadlineLabel 使用按日期、序号排序后第一个仍可取消部分的提示；没有可取消部分时为 null。
新增 `parts` 按日期、序号排序；每部分含现有单日客户视图字段（orderNo,pickupDate,pickupDateLabel,
statusText,statusKind,fulfillment,items,金额,canCancel 等）及 `cutoffAt` ISO。客户仍看不到 paid、内部 ID/名额。
状态必须按 parts 展示；顶层原有状态/商品字段保留最早部分值供兼容，不代表整组状态。drawCode/drawUsed/drawState
在顶层代表整组唯一抽奖码。

`POST /api/o/{token}/cancel`：`{"pickupDate":"2026-12-10"}` 只取消该部分；`{}` 或旧的空 body
取消所有仍可取消部分，已经过截止/进入制作等部分保留。指定不可取消日期返回原错误并带 pickupDate；
不存在的组内日期 NOT_FOUND。没有可取消部分但仍有 NEW/CONTACTED/CONFIRMED 部分时返回 CUTOFF_PASSED。
每次成功取消只入队一封列出本次取消部分的邮件，在响应后发送。成功保持 `{status:"CANCELLED"}`，客户端重新 GET 获取各部分状态/剩余总额。
取消券承载部分按 D197 返券；取消其他部分 **不** 改优惠，即便剩余小计不足门槛（规则 5）。
持码部分取消/拒绝时把码转至最早有效部分，全部取消才退休；不重复发码。

### 后台查询与付款

`GET /api/admin/orders` 新增 `groupId=<uuid>` 过滤器，可与原日期/status 等过滤组合。
列表仍逐日逐部分分页，分组行新增：
`group:{id,size,totalCents,paid,partNos:string[]}`。size/partNos 包含全部部分，totalCents/paid 仅计有效部分；
没有有效部分时 totalCents=0、paid=false。其他筛选不缩小 group 汇总范围。

详情新增 `group:{id,size,totalCents,paid,partNos,parts:[{id,pickupDate,orderNo,status,totalCents}]}`；
viewUrl 指向组最早部分。状态/编辑继续传单部分 id 和该部分 expectedUpdatedAt；改单不能把日期改为同组已有日期（VALIDATION）。
付款接口请求/响应不变；操作有效部分的 paid/method 会在一次事务中设置/清除全部有效部分的
paid/paidMethod/paidAt，并逐部分审计、更新 updatedAt。操作已取消/拒绝部分只更新该部分，响应始终反映被操作部分。
恢复取消/拒绝部分时，继承有效兄弟部分的付款字段，并记录付款字段的 before/after 审计。UI 写入后须刷新兄弟部分的版本。
