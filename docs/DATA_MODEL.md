# 数据模型

> Postgres + Prisma。下面用接近 Prisma 的写法描述，字段名在代码里用 camelCase。
> 时间戳一律存 UTC（`timestamptz`）；取货日期存 `date`（不带时区，指芝加哥当地的那一天）。金额一律是美分整数。

## 1. 表

### Setting（只有一行）

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| orderingEnabled | bool | **false** | 接单总开关 |
| cutoffTime | text | `"20:00"` | 截止时刻（芝加哥时间） |
| defaultDoughLimitG | int | 1600 | 开放日期没单独设置时用 |
| defaultDeliveryLimit | int | 8 | 同上 |
| deliveryFeeCents | int | 500 | 不满门槛时的运费 |
| freeDeliveryMinCents | int | 2500 | 免运费门槛（套餐折扣后的小计） |
| maxQtyPerItem | int | 8 | 每单每款上限 |
| ownerWechatId | text | `""` | 显示在成功页、订单页 |
| showWechatOnHome | bool | false | 是否在首页页脚也显示店主微信号 |
| pickupNote | text | `"自提时间在下午 5 点以后，具体时间微信确认"` | |
| bakingTextBread | text | `"正在为你制作大面包！"` | 订单含面团类商品时 |
| bakingTextOther | text | `"正在为你制作布蕾！"` | 订单只有独立限额商品时 |
| updatedAt | timestamptz | | |

### Product

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| name | text | 例如"奶酥红豆包" |
| unitLabel | text | 商品计量单位，非空，默认「个」（D170）。API 去首尾空白后 1–4 个 Unicode 字符，如「个」「杯」「小盒」「pack」。迁移 `20261101120000_product_unit_label`：已有名称含「布蕾」的商品回填「杯」，其余「个」；与产能模式无关 |
| description | text | |
| imageUrl | text? | 封面照片的冗余副本（= 第一张 ProductImage，每次改照片同步）；空时显示兔子占位图 |
| fieldColor | text? | 首页背景色 `#RRGGBB`（大写，CHECK 约束），空 = 默认奶白 `#EFE7DA`（D95）；字色由 `src/lib/fieldColor.ts` 按对比度算出 |
| unitPriceCents | int | |
| bundleSize | int | 默认 4 |
| bundlePriceCents | int? | 空 = 没有套餐 |
| capacityMode | enum | `DOUGH_PER_UNIT` / `DOUGH_PER_ROUND` / `INDEPENDENT` |
| doughG | int? | `DOUGH_PER_UNIT` 必填 |
| roundG | int? | `DOUGH_PER_ROUND` 必填 |
| piecesPerRound | int? | `DOUGH_PER_ROUND` 必填 |
| dailyLimit | int? | `INDEPENDENT` 必填，默认上限 |
| batchYield | int? | NORMAL 用于生产汇总（布蕾 3）；GROUP 为每只块数（D192） |
| leadDays | int | 面团类默认 1，布蕾 2 |
| pickupWeekdays | int[] | 可取货的星期几（D115），0 = 周日 … 6 = 周六，按芝加哥取货日期算；`[]` = 每天都可以（默认，现有商品不变）。存成从小到大、不重复；选满 7 天存成 `[]`。CHECK：只能是 0–6、没有 NULL、不能 7 个都有。迁移 `20261027120000_product_pickup_weekdays` |
| status | enum | `ACTIVE` / `PAUSED` / `ARCHIVED`（下架，前台不显示） |
| newUntil | timestamptz? | 新品截止时间（N1 / D179），null = 非新品；服务器 now 严格小于此值才是新品。开启 / 再次开启设为 now + 168 小时，关闭置 null，省略保持原值；与商品审计同事务。迁移 `20261102120000_product_new_until` 仅加可空列，无回填，已有商品均为 null。仅后台返回原值，客户只看到计算后的 `isNew` |
| sortOrder | int | |

用 Zod 校验"方式 ↔ 必填字段"的对应关系，数据库层加 CHECK 约束兜底。

### ProductFlavor（F1 / D175）

`id uuid` 主键、`productId uuid → Product`、`name text`（trim 后 1–12 Unicode 字符）、
`priceCents int`（0–1,000,000）、`active bool`（默认 true）、`sort int`（默认 0）、
`createdAt / updatedAt timestamptz`。按 `(sort, id)` 排序，索引 `(productId, sort)`。
所有口味共用商品名额，F2 另加各口味限额；合并商品数量后才检查每单上限、面团、大圆包和独立限额。

至少一个 active 口味时，新行必须选择该商品的 active 口味。口味行使用
F2 的口味单价／口味套餐价和商品 bundleSize，不使用商品套餐价；无 active 口味且未选择口味时沿用原价格/套餐。
`Product.unitPriceCents` 保留作展示回退，不覆盖已选口味价格。

口味修改在 Product 行排他锁下与 AuditLog 一起提交；下单/改单在原 OpenDate/Order 锁之后，
按商品 UUID 升序取得 Product 共享锁，再校验口味及读取价格，直到业务事务提交。
不提供硬删除接口（停用即下架）；订单对 `(flavorId, productId)` 的复合外键同时保证归属和 RESTRICT 删除。
迁移 `20261101200000_product_flavors` 保留旧订单金额、行和快照，新增字段为 NULL。

F1 回归：`tests/db/flavors.test.ts` 覆盖混合口味的整天取整、独立限额、并发下单/改单、
数据库价格和快照、失效/跨商品/缺失口味、旧 NULL 行及汇总邮件；`flavors.api.test.ts`
覆盖后台认证/Origin、CRUD/排序、报价、审计原子性；`migration.flavors.test.ts` 在独立
`*_test` 库验证旧数据保留、归属外键、NULL/非 NULL 唯一性及禁止删除。
现有 CAPACITY_RULES 单元例子继续运行，提示搜索另有混合口味与穷举最优结果的回归。

### ProductImage（D98）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| productId | uuid → Product | 删商品时级联删除 |
| url | text | `/api/images/<key>` |
| sortOrder | int | 0 = 封面；每次增删/排序后重排成 0..n-1；索引 (productId, sortOrder)，不设唯一约束（交换顺序时不会冲突） |
| createdAt | timestamptz | |

每款商品最多 6 张（服务器在持有商品行锁的事务里检查）。迁移 `20261026120000_product_colour_and_photos`：已有 `imageUrl` 的商品各得一条 sortOrder 0 的 ProductImage；按名字给现有商品设 fieldColor（奶酥红豆包 #DCC5BB、岩烧乳酪包 #F0BF45、奶酪角 #CFDDEA、焦糖布蕾 #B05219、巧克力奶酥吐司 #5A3A2A，名字不存在就跳过）。

### OpenDate

| 字段 | 类型 | 说明 |
|---|---|---|
| date | date，主键 | 取货日期 |
| isOpen | bool | 店主取消勾选后为 false，行保留（锁和历史都需要它） |
| doughLimitG | int? | 空 = 用默认值 |
| deliveryEnabled | bool | 默认 true |
| deliveryLimit | int? | 空 = 用默认值 |
| note | text? | 店主备注 |

### OpenDateProductLimit

`(date, productId)` 主键，`limit int`。为独立限额商品按天覆盖上限。

### Order

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| pickupDate | date | 外键 → OpenDate.date |
| seq | int | 这一取货日的第几单；`unique(pickupDate, seq)` |
| orderNo | text | 显示用，`MMDD-NNN`，例如 `1024-003` |
| viewToken | text，unique | 32 字节随机数的 base64url（43 个字符） |
| wechatId | text | 去掉首尾空格，1–40 个字符 |
| fulfillment | enum | `PICKUP` / `DELIVERY` |
| status | enum | 见第 2 节 |
| subtotalCents / deliveryFeeCents / totalCents | int | 下单或改单时算好存下；total = subtotal − discount + delivery fee |
| couponId / discountCents | uuid? / int | D197：券关联、折扣（默认 0）；金额与兑换同事务 |
| note | text? | 顾客备注，最多 300 字 |
| cutoffAt | timestamptz | 见 `CAPACITY_RULES.md` 第 6 节 |
| source | enum | `WEB` / `ADMIN` |
| paid | bool | 默认 false |
| paidMethod | enum? | `WECHAT` / `ZELLE` / `VENMO` / `CASH` / `OTHER` |
| paidAt | timestamptz? | |
| idempotencyKey | text?，unique | 前端每次打开确认页生成一个 UUID |
| ipHash | text? | sha256(ip + 服务器密钥)，只用于频率限制 |
| createdAt / updatedAt / confirmedAt / cancelledAt | timestamptz | |
| cancelledBy | enum? | `CUSTOMER` / `ADMIN` |

### OrderItem

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| orderId | uuid | |
| productId | uuid | |
| nameSnapshot | text | 下单时的商品名 |
| flavorId | uuid? | → ProductFlavor；与 productId 复合外键保证口味归属；历史 NULL |
| flavorName | text? | 下单时的口味名快照；NULL 表示无口味，后台仅显示商品名（D185） |
| qty | int | ≥ 1 |
| unitPriceCents / bundleSize / bundlePriceCents | 快照 | 价格按快照算，以后改价不影响 |
| lineTotalCents | int | |
| isGift | bool | 默认 false；D197 赠品独立 $0 行，仍占容量 |

订单行 `(orderId, productId, flavorId)` 唯一，另有部分唯一索引限制每个订单商品最多一行 NULL 口味。
重复购物车行只按商品＋口味合并。店主改单中同商品同口味沿用数据库中的价格/名称快照（D45），
新口味取当前数据库价格且必须仍在售；已有商品＋口味行允许口味已停用，仍校验归属并保留快照。不传 items 的备注等编辑保留旧快照。
原订单有 NULL 行的商品可以提交显式 `flavorId: null` 保留旧行，遗漏字段不代表保留许可。

**名额按商品的当前设置计算，价格按快照计算。** 店主改了某个商品的克数或切法，是因为以后真的要这么做，所以已有订单也按新设置占面团。改完之后，日历上会把因此超限的日期标红。

### AuditLog

| 字段 | 说明 |
|---|---|
| id、at | |
| actor | `ADMIN` / `CUSTOMER` / `SYSTEM` |
| action | 例如 `order.create`、`order.status`、`order.edit`、`order.override`、`order.cancel`、`order.paid`、`date.update`、`product.update`、`settings.update`、`ordering.toggle`、`admin.login`、`admin.login_failed` |
| entityType、entityId | |
| before、after | JSON |
| reason | 超限强制、拒绝订单时必填 |

### Notification（待发队列）

| 字段 | 说明 |
|---|---|
| id | |
| kind | `NEW_ORDER` / `CUSTOMER_CANCELLED` / `DAILY_SUMMARY` / `PASSWORD_RESET` / `GAME_WINNER`（每周游戏冠军，D114，`dedupeKey = game_winner:<weekKey>`） |
| dedupeKey | unique，例如 `new_order:<orderId>`、`summary:2026-10-23` |
| payload | JSON |
| status | `PENDING` / `SENT` / `FAILED`（重试 8 次后） |
| attempts、lastError、nextAttemptAt、createdAt、sentAt | |

### 管理员

- **AdminUser**：`username` unique、`passwordHash`（argon2id）、`failedCount`、`lockedUntil`。
- **AdminSession**：`tokenHash`（cookie 里存原始随机值，表里只存 sha256）、`userId`、`expiresAt`（30 天）、`lastSeenAt`。
- **PasswordReset**：`tokenHash`、`expiresAt`（15 分钟）、`usedAt`。

### ManualIncome（手动记账，D87）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| date | date | 记在哪一天（和订单的取货日同一口径） |
| amountCents | int | > 0，美分 |
| note | text | 1–100 字 |
| paidMethod | PaidMethod | 微信 / Zelle / Venmo / 现金 / 其他 |
| createdAt / updatedAt | timestamptz | |

### ManualIncomeItem（手动记账里选填的商品）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | uuid | |
| incomeId | uuid → ManualIncome | 删除记录时一起删 |
| productId | uuid → Product，可空 | 商品被删时置空 |
| nameSnapshot | text | 记录时的商品名 |
| qty | int | 1–999 |

增删改都写 AuditLog（entity `manual_income`）。

### RateLimitHit

`key`（例如 `order_ip:<ipHash>`）、`at`。查询最近 10 分钟的条数（D86）；超过 24 小时的记录在每 5 分钟的定时任务里清理。

### AssistantUsage（小小🐰 每天的句数，D118）

| 字段 | 类型 | 说明 |
|---|---|---|
| day | date | America/Chicago 的日期 |
| ipHash | text | 访客 IP 的哈希；`'*'` = 全站合计那一行 |
| count | int | 这一天问了几句 |

主键 `(day, ipHash)`。每句话在调用 DeepSeek 之前用一条 `INSERT … ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count` 原子加一（先加访客，没超才加全站），所以并发请求也不会越过上限。**不存任何对话内容**，日志里也没有。今天以前的行由每 5 分钟的清理任务删除。

### 消除大面包的表（D100–D105）

**GameTier**：店主配置的等级（最多 8 档面包 + 大面包，D107）。`id`、`productId`（→ Product，商品被删时置空）、`sortOrder`（从小到大）、`imageUrl`（去掉白底的图，可空，空则用商品封面）、`name`（可空，1–12 字符：游戏专用面包的名字，或覆盖商品名）、`fieldColor`（可空，`#RRGGBB`，有 CHECK：游戏专用面包的底色，或覆盖商品颜色；空 = 商品颜色，再空 = 预设色轮换）、`isBig`（大面包那一行，logo 图）、`createdAt`、`updatedAt`。非大面包且 `productId` 为空 = 游戏专用面包（商品被删后留下的等级也一样，名字可能为空，后台提示要先起名字）。没有任何配置时用在售商品作默认。

**GameRun**：一局。`id`、`seed`、`wechatId`、`nickname`、`tiersSnapshot`（开始时的等级配置，JSON）、`startedAt`、`finishedAt`（可空；有值说明已验证并保存）、`score`（服务器重放得到）、`drops`（通过验证的投放记录，JSON）、`dropCount`、`simSteps`（模拟步数，时长 = simSteps / 120 秒，后台给店主看）、`weekKey`（完成时所在周的周一，America/Chicago，`YYYY-MM-DD`；一局只能在开始后的下一个周一 0:00 之前完成，所以也是开始的那一周，D111）、`ipHash`（24 小时后由定时清理置空）、`hidden`（店主隐藏，默认 false）、`game`（`GameKind`：`BIG` 消除大面包，默认；`TU` 兔了个兔，D124；`M3` 兔兔三连烤，D135）、`playMs`（仅兔了个兔：最后一次点击的客户端毫秒）、`suspicious`（仅兔了个兔：点满 20000 次或点击间隔中位数 < 300 ms，后台标出给店主人工确认，照常上榜，D103）。兔了个兔的局 `drops` 存点击记录 `[{ id, at }]`、`dropCount` 为点击次数、`simSteps` 为空；`tiersSnapshot` 只有面包等级（没有大面包）。索引：`(game, weekKey, score desc)`、`wechatId`、`lower(wechatId)`、`startedAt`。

**GameBan**：被禁的微信号，`wechatId`、`reason`、`createdAt`。唯一性不区分大小写（数据库里 `lower("wechatId")` 的唯一索引，Prisma 里写不出来，只在迁移 SQL 里）；查询用 `mode: "insensitive"`。

**M3（S9 / D151、D154）**：每个 GameRun 是一次周关卡尝试。迁移 `20261031180000_game_levels` 增加可空 `level`（正整数）与 `passedAt`（服务器过关时间；有值必须有 level 和 finishedAt），以及按 game/week/lower(wechatId)/level 的已过关索引；旧局与其他游戏保持 NULL。开始时存 weekKey、level、v3 确定性 seed 和前 4/5/6 种面包快照（配置至少六种）。结束时从周号/关数推导规则并回放：成功写 passedAt，失败只写 finishedAt 与真实分数，部分日志不能结束。drops 保存交换日志、dropCount 为步数、playMs 为末步毫秒、simSteps 为空；中位间隔 <400 ms 标可疑。GameAward 继续指向已过关尝试；榜单 score DTO 表示关数，数据库 score 仍是局内分数。周榜平手按最早 passedAt，未完成和失败尝试不入榜；实时活动独立显示。

**GamePrizeWeek**（D133）：`weekKey` 主键（America/Chicago 周一，`YYYY-MM-DD`）、`game`（`GameKind`）、`chosenBy`（`GamePrizeChosenBy` 枚举：`RANDOM` / `OWNER`）、`createdAt`（timestamptz，覆盖时保留）。首次请求该周时用 crypto 均匀选择已启用游戏，排除上周；全局事务 advisory lock 串行化周抽取与店主覆盖，主键保证每周只有一行。部署后补取缺失的已结束周时，也排除已经选好的下一周；如果两侧 OWNER 选择冲突，优先排除上一周。店主可以明确重复上周游戏，之后的自动抽取仍排除这个最终选择。

后台覆盖只改当前周，`chosenBy = OWNER`，同一事务写 `game.prize` AuditLog（actor `ADMIN`，entityType `GamePrizeWeek`，entityId 为周一；before / after 含 game、chosenBy）。历史周选择不随新周抽取变化；邮件只使用已结束周的记录。`GameAward` 仍保留各游戏历史联系 / 兑奖记录。

**GameAward**：每个游戏每周一条，`game`（同上，默认 `BIG`）、`weekKey`（`(game, weekKey)` 唯一）、`runId`（→ GameRun，Restrict）、`contactedAt`、`redeemedAt`、`note`。

后台对这些表的写入都写 AuditLog（后台页面任务负责）。游戏接口使用 `RateLimitHit`，key 为 `game_start_ip:<ipHash>`、`game_finish_ip:<ipHash>`（兔了个兔：`tu_start_ip:`、`tu_finish_ip:`），窗口 1 小时。迁移 `20261028120000_game_kind` 只加列：已有的局和奖励都是 `BIG`；`GameBan` 三个游戏共用。

## 2. 订单状态机

```
NEW ──▶ CONTACTED ──▶ CONFIRMED ──▶ BAKING ──▶ READY ──▶ COMPLETED
 │          │             │  └──────────────────▲（可跳过 BAKING）
 │          │             └──▶ READY / COMPLETED（可跳过）
 ├──────────┼─────────────┴──▶ CANCELLED（顾客：截止前；店主：任何未完成状态，需原因）
 └──────────┴──▶ REJECTED（只能从 NEW、CONTACTED，需原因）
```

- 只能往前走（可以跳过中间状态），不能退回。店主点错了，用"改单"里的"更正状态"，必须写原因并记入日志。
- 代客下单直接从 `CONFIRMED` 开始。
- `READY` 在前台按 `fulfillment` 显示"可以取货了"或"正在配送"。
- 进入 `CONFIRMED` 时写 `confirmedAt`。

### 顾客看到的状态

| 状态 | 文案 |
|---|---|
| NEW、CONTACTED | 已收到，等待确认（请加店主微信 {ownerWechatId}） |
| CONFIRMED | 已确认 |
| BAKING | 订单里有面团类商品 → `bakingTextBread`，否则 `bakingTextOther` |
| READY + PICKUP | 可以取货了 |
| READY + DELIVERY | 正在配送 |
| COMPLETED | 已完成 |
| CANCELLED、REJECTED | 订单已取消 |

## 3. 索引

- `Order(pickupDate, status)`：统计某天名额。
- `Order(wechatId, pickupDate)`：每个微信号的未确认订单数。
- `Order(createdAt desc)`：后台列表。
- `Notification(status, nextAttemptAt)`：重试。
- `RateLimitHit(key, at)`。

## 4. 下单事务（不超卖的关键）

在**一个**数据库事务里，按顺序：

1. `SELECT … FROM "OpenDate" WHERE date = $1 FOR UPDATE`。不存在或 `isOpen = false` → 拒绝。**同一天的下单从这里开始排队。**
2. 读 `Setting`：`orderingEnabled = false` → 拒绝。
3. 读购物车里的商品：有不在售的 → 拒绝；数量超过 `maxQtyPerItem` → 拒绝。
4. 算 `cutoffAt`；`now ≥ cutoffAt` → 拒绝。`now` 由调用方传入，便于测试。
4b. 购物车里有商品这天（星期几）不能取（D115）→ 拒绝 `WEEKDAY_UNAVAILABLE`（附 `productIds`）。在同一个锁住这一天的事务里检查。
5. 频率限制：IP 最近 10 分钟 ≥ 5 笔（D86），或这个微信号这天已有 2 笔 `NEW`/`CONTACTED` → 拒绝。
6. 读这一天所有占名额订单的明细，用 `CAPACITY_RULES.md` 的纯函数算 before / after：面团、每个独立限额商品、配送单数。任何一项超 → 拒绝，并返回推荐日期（推荐日期在事务外另算即可，只是展示）。
7. `seq = coalesce(max(seq), 0) + 1`（这一天已被锁住，所以安全）；生成 `orderNo`、`viewToken`。
8. 插入 Order、OrderItem、AuditLog（`order.create`）、Notification（`new_order:<id>`）。
9. COMMIT。
10. 事务**之后**尝试发送这条通知；失败只更新 Notification 的 `attempts` / `nextAttemptAt`，不影响已经成功的下单响应。

**幂等**：`idempotencyKey` 冲突时，不报错，直接返回已有订单的 `viewToken`，让前端跳转到同一个订单页。

**店主改单**：同样的流程，但第 6 步的 before 不含这笔订单原来的明细；如果改了取货日期，就**按日期从早到晚**依次锁住新旧两天，避免死锁；超限时返回所有超限项（包括 `WEEKDAY`：商品这天不能取），店主填写原因后带 `override=true` 重新提交。店主代客下单同样：星期几限制和名额一样可以写原因超限。

**顾客或店主取消**：锁住这一天 → 改状态 → 写日志 →（顾客取消时）写入 `customer_cancelled:<id>` 通知。

## 5. 必须有的数据库测试

在真实的 Postgres 上跑（本地 Docker，或 Neon 的测试分支），不能用 mock。并发测试里每个请求用**不同的微信号和 IP**，否则会先被频率限制挡住，测不到名额逻辑：

1. **并发不超卖**：某天还剩 2 个红豆包的面团（140 g），20 个请求同时各下 1 个红豆包 → 恰好 2 个成功，18 个返回"已满"，最终用量正好等于上限。
2. **奶酪角并发**：某天面团已满、奶酪角 3 个（剩 1 角），10 个请求同时各下 1 个奶酪角 → 恰好 1 个成功。
3. **布蕾并发**：剩 2 杯，10 个请求各下 1 杯 → 恰好 2 个成功。
4. **配送并发**：配送剩 1 单，5 个配送订单同时提交 → 恰好 1 个成功，其余返回"配送已满，可选自提"。
5. **幂等**：同一个 `idempotencyKey` 并发提交 5 次 → 只生成 1 笔订单，5 次都返回同一个 `viewToken`。
6. **跨日改单不死锁**：两个改单请求同时把 A→B、B→A 互换日期 → 都能完成或其中一个按超限拒绝，不会卡住。
7. **seq 唯一**：并发下单后，同一天的 `seq` 连续且不重复。

**S5 / D136 实时成绩**：增量迁移 `20261030210000_game_live_scores` 只为 `GameRun` 增加可空 `updatedAt`、`progressAttemptAt`（均 timestamptz(3)）。`score` 与 `drops/dropCount/simSteps/playMs/suspicious` 复用为最后一次从头验分的结果；`updatedAt` 为首次验分或已验证分数上升的时间（未完成局同分排序依据，分数不变时不推进），`finishedAt = null AND updatedAt != null` 表示已有未完成成绩。`progressAttemptAt` 原子限流，验证失败也计入 8 秒间隔；已有验分成绩的未完成局用此字段判断 30 秒内活动，不影响同分排序。finish 保存最终成绩并清空 `updatedAt`，不影响原有结束幂等。`weekKey` 为开局周；旧局过周不可再改，清理仅删除没有任何验分进度的未完成局，已验分未完成局及其操作证据与已完成局采用相同保留策略，供历史周榜、奖励和邮件引用。关停实时功能不删除这些记录。

### GRAB（D145，G2）

增量迁移 `20261031120000_game_kind_grab` 仅为 PostgreSQL `GameKind` 枚举追加 `GRAB`；
不重写 BIG/TU/M3 的 GameRun、GameAward、GamePrizeWeek，也不改变默认值、索引或唯一约束。
GRAB 共用这些表及禁止上榜名单；后台与冠军邮件按 game 隔离。

- `seed`：`v${GRAB_ENGINE_VERSION}.<128-bit random hex>`，版本不一致的未完成局拒绝 finish/progress。
- `tiersSnapshot`：开局的全部非 big 配置和照片信息，按 sortOrder；重放只验证并提取唯一 id，至少三档。
- `drops`：此游戏存 `number[]` launch ticks，严格递增；`dropCount` 为尝试次数。
- `playMs`：`round(endTick * 1000 / 60)`，能准确还原 endTick；不把切后台和主动暂停时间计入。
- `score`、`updatedAt`、`progressAttemptAt`、`weekKey`：沿用 D136/D143 实时成绩语义。
  未完成但已验分的局和日志保留；finish 清空 updatedAt 并固定 finishedAt。
- `suspicious`：相邻 launch 毫秒间隔中位数 < 350ms；仅提醒店主，不取消排名。

数据库测试：`tests/db/grab.test.ts`、`grab.admin.test.ts`、`migration.grab.test.ts`，覆盖真实
Postgres 迁移保留、重放/墙钟限制、版本/周过期、少于三档、并发幂等、实时榜单、后台和邮件。
只使用名字以 `_test` 结尾的数据库；本任务独立库为 `bunbunny_grab2_test`。

### RUN additive migration (D146)

`20261031130000_game_kind_run` adds `RUN` to `GameKind` after GRAB, without changing existing
runs, awards or prize weeks. RUN uses `GameRun` with empty `tiersSnapshot`, versioned random
seed, canonical `{tick,dir}[]` in `drops`, input length in `dropCount`, active end tick converted
to rounded milliseconds in `playMs`, and replay-derived `score`. No client score is trusted.
The end tick is recoverable as `round(playMs*60/1000)`. `suspicious` flags median gaps below
120 ms or active duration over ten minutes, without excluding ranking. Existing live progress,
retention, shared bans and `(game,weekKey)` award behavior apply unchanged. Winner notifications
resolve RUN through the selected historical `GamePrizeWeek`. No tier configuration is required.

## E1 面包币（D170）

- `CoinLedger`: UUID `id`, `wechatIdNorm` (trim/lowercase), integer `delta`, enum `reason` (`GAME_RUN`, `ORDER`, `PURCHASE`, `ITEM_USE_REFUND`, `ADMIN`), text `refId`, timestamptz `createdAt`. Unique `(reason, refId)`; index `(wechatIdNorm, createdAt)`. DB trigger rejects UPDATE/DELETE. Migration does not backfill old runs/orders.
- Balance is `SUM(delta)`, no mutable duplicate. Every economy transaction takes `pg_advisory_xact_lock(hashtextextended('coins:' || normalizedId, 0))` before reading balance or changing inventory. This prevents concurrent overspend and daily-cap races even when no wallet rows exist.
- `Inventory`: composite primary key `(wechatIdNorm, item)`, integer `count >= 0`. Code catalog holds game and price; new games can extend it. No automatic expiration or refund of items.
- Verified finish claim, GAME_RUN award and TD deductions commit together. Duplicate finishes deduct/award once; insufficient items rolls back finish too. Daily sum uses `createdAt AT TIME ZONE 'America/Chicago'` (23/25-hour DST days supported). Daily remaining amount may reduce an award below 5 or to zero.
- Existing order lock order remains OpenDate → Order → wallet. ORDER initial refId is order UUID; correction/recompletion uses `orderId:previousUpdatedAt`. Reversal negates outstanding award; recompletion restores original amount/recipient. Historical pre-E1 completions have no award to reverse. Negative balance after reversal is permitted, but cannot fund purchases. Status AuditLog and coins share the transaction; notification paths unchanged.
- `countItemUses` in `src/lib/td/itemUses.ts` is the requested local D9 stub: counts `{type:"item", item:"bomb"|"bell"|"slide"}`. Current replay rejects item actions until D9 provides real gameplay; no replay checks are relaxed.
- Real Postgres coverage: `economy.test.ts` (concurrency, completion/correction, cap/DST, moderation, atomic inventory), `migration.economy.test.ts` (additive migration, immutable ledger, uniqueness and count/identity checks). Use only validated `*_test` databases.

- Shop identity is self-reported (D170/Q11=A), with no viewToken or ownership check. Purchases append CUSTOMER `shop.purchase` AuditLog in the wallet transaction, including normalized identity, item, qty and cost. No raw IP is stored; hourly game rate-limit buckets enforce both IP-hash and normalized identity limits.

## F2 — ProductFlavor daily capacity and bundles (D180)

`ProductFlavor.dailyLimit Int?` is a default per-pickup-date piece limit; null means
unlimited. `ProductFlavor.bundlePriceCents Int?` is the flavour bundle price; null
means no bundle. Bundle size remains `Product.bundleSize`. Migration
`20261102180000_flavor_limits_bundles` adds nullable columns without a backfill.
Database checks enforce nonnegative limits and positive non-null bundle prices.

`OpenDateFlavorLimit { date DateTime @db.Date, flavorId String @db.Uuid, limit Int }`
has composite primary key `(date, flavorId)`. Both foreign keys cascade on parent
deletion, matching OpenDateProductLimit. Limit is nonnegative; deleting the override
restores the flavour default (including unlimited). No new order snapshot fields:
existing unitPriceCents/bundleSize/bundlePriceCents carry the flavour price snapshot.

All capacity-taking paths use the extended pure `checkDay` under the existing
OpenDate FOR UPDATE lock: customer create, owner create/edit/date moves and status
corrections that restore occupancy. There is no customer edit endpoint in this
branch; customer cancellation releases occupancy through the existing locked path.
Order reads retain flavorId for after recomputation. Product SHARE locks serialize
current flavour settings with admin flavour mutations (Product FOR UPDATE), acquired
after day/order locks. Status restoration now uses these locks too.

Calendar date writes lock OpenDate before reading limits/usage and upsert/delete
flavour overrides in the same transaction as `date.update` AuditLog. Below-usage
changes follow existing confirm/warning semantics. Flavour create/update audits
include both new fields. Order overrides use existing reason + `order.override` audit.

DB tests connect only to validated names ending `_test`, including scratch migration
maintenance connections. The primary test database must already exist; globalSetup
applies migrations to that database without connecting to a maintenance database.

## 8. 拼单与现货迁移（D192–D194）

迁移 `20261108000000_group_stock`：

- Product.saleMode `SaleMode NORMAL|GROUP NOT NULL DEFAULT NORMAL`；groupMin nullable int。
  GROUP 必须 INDEPENDENT，1≤groupMin≤batchYield；dailyLimit/按日覆盖单位为只，NORMAL 不变。
- ProductFlavor.pickupWeekdays `int[] DEFAULT []`，星期值 CHECK + 服务层商品子集校验。
- GroupPool：uuid 主键，date→OpenDate，productId→Product，nullable flavorId 与 productId 复合外键；
  decision `OPEN|CONFIRMED|FAILED DEFAULT OPEN`，minOverride nullable 正整数，decidedAt timestamptz、note。
  `(date,productId,flavorId)` 唯一；额外部分唯一索引保证 null 口味也只有一个池。不存进度计数器。
- StockLot：uuid 主键，date/productId/flavorId 外键，qty≥0，madeAt nullable timestamptz，sellUntil timestamptz，
  closed default false，note，createdAt；groupPoolId nullable 外键记录余块来源。
  部分唯一索引保证每池至多一个未关闭 lot。通用现货 groupPoolId=null。
- OrderItem：ifNotFormed `CONTACT|CANCEL` nullable；stockLotId nullable 外键、RESTRICT。
  行唯一性变为 `(orderId,productId,coalesce(flavorId,''),coalesce(stockLotId,''))`，允许同款预订和现货同行下单但分别定价、保存。
  旧数据自动为 null，不改订单金额、状态或日期。

所有池决定、现货修改、余块转换在 READ COMMITTED 事务中先锁 OpenDate 再读取有效订单统计，业务与 AuditLog 原子提交。
下单/改单/恢复先锁日期，再锁订单（如有），再锁商品；现货 after 超 qty 是硬拒绝，不能用店主 override 绕过。
取消无需计数器更新。商品更新按日期升序锁已有 OpenDate 后锁商品，切换 GROUP 在同事务确认已有未来池；
若读到并发新增且未锁的已占额日期，返回 STALE 整体回滚，可重试。余块生产预留见 CAPACITY_RULES §11。
查询可用日期使用 REPEATABLE READ READ ONLY 快照；公开池只投影数量、门槛、状态，不包含订单数/顾客/备注。

Round 1: no schema/migration changes. Product updates lock only today's/future OpenDate rows, and only for changed saleMode/capacity fields, before locking the product. Re-grandfathering preserves existing GroupPool rows. Conversion confirms and audits in the same transaction. All readers reuse loadPoolReservations (open qty / closed sold). See CAPACITY_RULES for FIFO and inherited edit fields.

## Thanksgiving draw (D196–D198)

Additive migration `20261129120000_thanksgiving_draw`:

- DrawCampaign singleton: enabled (seeded false), startAt/endAt/couponEndAt timestamptz.
- DrawPrize: label/kind, thresholdCents/amountCents, optional productId/flavorId, qty,
  integer weight/cap/awarded/sort, active. Coupon terms are copied at spin time.
- DrawCode: unique random code, OWNER|ORDER source, unique optional orderId, usedAt, createdAt.
  Cancellation retires unspun earned codes with usedAt and a draw.code.revoke audit.
- DrawCoupon: unique redeem code and drawCodeId, prize provenance, normalized identity,
  source, immutable prize terms, expiresAt, AVAILABLE|REDEEMED|EXPIRED, voided,
  unique optional redeemedOrderId. Expiry is evaluated on reads/redemption; no job changes orders.
- DrawOwnerClaim: identity primary key and unique couponId; permanent once first redeemed.
- Order: nullable couponId, discountCents default 0. Historical cancelled orders may refer to a
  returned coupon; redeemedOrderId identifies the sole current redemption.
- OrderItem: isGift default false; line identity adds this flag so bought/gift food never shares
  pricing bundles. Gift CHECK requires zero unit and line price. Existing lines remain unchanged.

Lock order: OpenDate(s) → Order (existing mutations) → Product SHARE → owner identity advisory
lock → conditional coupon update. Spin/config, status issuance and reward revocation use
DrawCampaign FOR UPDATE to serialize with spins. Revocation runs inside the cancellation transaction. No draw write acquires OpenDate after a coupon lock.
Order insertion, redemption, gifts, audit and outbox all commit or roll back together.

Real Postgres tests: `tests/db/draw.test.ts`, `tests/db/draw.api.test.ts`,
`tests/db/migration.draw.test.ts`; pure math and net ledger: `tests/unit/draw.test.ts`. Test DB
`bunbunny_draw_test` only, selected via TEST_DATABASE_URL. Standard globalSetup.ts is unchanged.

## 一单多天取货（D200，owner 12/01）

迁移 `20261201000000_order_group` 仅给 `Order` 新增 `groupId UUID NULL` 和 `Order_groupId_idx`；
不建 OrderGroup，不回填旧订单。每个部分仍独立保存 pickupDate/seq/orderNo/viewToken、items、金额、
cutoffAt、status、库存/池关联。新建组有 2–4 个不同日期，单日 groupId=null。

不变量与锁：

- 创建按幂等键 advisory lock → 所有 OpenDate 按日期升序 FOR UPDATE → 原有单日校验与写入。
  同一事务内创建所有部分、逐部分 AuditLog、一次兑换和一封 NEW_ORDER；失败无订单、审计、通知或兑换残留。
  IP 计一次请求，微信未确认数量仍逐日检查。幂等键存最早部分，重试校验来源/微信号/日期集合后返回组。
- 组内修改先取得 groupId advisory lock，再沿用 OpenDate → Order → Product 的锁序。
  付款可不锁日期，但持组锁并在一个事务中同步所有有效部分及逐部分审计；updatedAt 均递增。
  取消全部先锁所有涉及日期，逐部分遵守状态及 cutoff；不自动取消已过截止部分。
- 展示顺序 pickupDate、seq；组总额为非 CANCELLED/REJECTED 部分的 totalCents 之和。
  付款存储仍在部分上，台账/仪表盘继续逐部分求和，不额外加组金额。
- 券仅存在一个部分；门槛用整组小计，折扣仍不能超过承载部分小计。取消其他部分不会重算优惠。
  抽奖码仍用既有唯一 orderId；同组确认串行且查询所有兄弟部分，取消持码部分时迁移至有效兄弟部分。
  组码退休以 draw.code.revoke 审计为准，不把接收部分过去的取消记录误认为新迁入码已退休。
- 管理员改单仍逐部分；恢复取消部分继承已有有效兄弟部分付款，返券恢复按组小计验证。

真实 Postgres 回归：`orders.multiday.test.ts`、`multiday.api.test.ts`；使用显式 `_test` 数据库，
保留所有既有单日、并发、拼单/库存和抽奖测试。
