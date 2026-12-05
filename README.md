# 跨境货运预约与交接台账

计划员发布班次与运力，承运方预约货物。起运场站保存进场称重、复核和暂存仓位，装车后生成交接清单。目的场站凭清单核收并独立裁决差异，财务按实际处置计费。所有演示组织、时刻、运单、费率和凭证均为合成数据。

## 运行

需要 Node.js 22.16 或更高的 22.x 版本。首次准备开发环境运行 `npm ci`，之后可离线测试、构建和验收。

```sh
npm test
npm run build
npm run acceptance
PORT=3040 npm start -- ./freight.sqlite
```

容器可用 `docker build -t terminal-freight .` 构建，运行 `docker run --rm --network none terminal-freight` 执行 HTTP 验收。验收使用自己的合成时间和内存数据库。实际服务只监听回环地址，使用指定路径的 SQLite 台账。使用 `node dist/src/cli.js verify ./freight.sqlite` 检查写入记录、凭证引用和业务数量。

## 接口

`POST /commands` 接收 JSON，字段为 `command`、`data`、`key` 和可选的全局版本 `expected`。同一身份以相同请求号重发相同请求会获得原回执。失败请求不消耗请求号，也不变更全局版本。JSON 读取接口为 `POST /queries`，只收 `command`、`data`。时间以毫秒时间戳传递，重量为整数公斤，金额为整数分，区间左闭右开。

调用来自受信任的本地客户端。接入其他系统时，先经可信代理认证身份，再由代理设置 `X-Freight-User`、`X-Freight-Role` 和 `X-Freight-Scope`，覆盖外部同名字段。计划员和财务有全局操作权限。场站角色用场站号作权限范围，承运及其交付代理使用组织号。健康接口为 `GET /health`，`GET /audit` 仅向计划员和财务开放。

### 预约和进场

- `tariff.publish` 登记 `id,start,end,rates,denialFee,noShowFee`。常温与冷藏各自定义基础费、每件费和每百公斤费，重量按整百公斤向上取整。
- `slot.open` 接收 `id,origin,destination,opens,cutoff,departs,capacityKg,capacityUnits,accepts,priceBook`。计划员可在装车前按当前占用调整双容量，或冻结新预约，已预约货仍可进站。
- 用 `booking.estimate` 读取当前可行性和报价摘要，再用 `booking.reserve` 提交 `id,consignment,slot,kind,load,termsHash`。报价预估不预留容量，真正预约时会重新核对。改班需同线路、有可用运力，并保留原报价。取消与改班都要引用票的当前版本。
- `gate.measure` 记录现场时点、封签、重量、件数和凭证摘要。修订磅单前须释放原仓位，并引用当前磅单摘要。实际数量替换该票的容量占用。
- `gate.inspect` 独立批准或留置当前磅单。明确退运才释放该票占用。冷藏货只可放入有冷藏能力的仓位。仓位暂存和移除由 `yard.place`、`yard.remove` 办理。

### 候补与限时确认

满班或双容量（重量公斤、处理件数）之一放不下时，承运人可登记候补；计划员先公布同班次分组的受理规则，系统再在容量事件后发出“当前真的放得下”的候补邀请。邀请是带锁定价格与截止时刻的承诺，在期限内以**暂留**占用重量和件数，普通 `booking.reserve`、改班和复磅的容量核对都把有效暂留计入，因此承诺不会被直接下单抢走。

- `waitlist.policy`（别名 `waitlist.publish`、`waitlist.open`，仅计划员）接收 `slot,order,allowed,offerTtl,blocked,reason`。`order` 是货类分组（`dry`/`chilled`）的受理优先顺序，组内按登记序号 FIFO；`allowed` 是允许候补的货类范围，且必须是班次 `accepts` 的子集；`offerTtl` 是邀请确认窗口毫秒数（截止时刻 = 发出时刻 + `offerTtl`，且不晚于发车）；`blocked` 取 `skip`（较早票放不下时本轮暂时跳过、先服务可兑现的后票，本票保留队列下次重核）或 `strict`（按公布顺序继续等，不越过前序）。修订规则不改变已发出邀请的价格与截止时刻。
- `waitlist.join`（仅承运人）接收 `id,consignment,slot,kind,load`，要求班次处于预约窗口且规则已公布、货类在 `allowed` 内、同承运人同运单无在途预约或有效候补。登记后立即尝试补发：放得下则条目直接变为 `offered` 并携带 `offer`（`offerId,issuedAt,deadline,quote,termsHash,hold,issueReason`），否则保持 `waiting`。
- 容量事件自动推进候补状态机：`booking.cancel`、`booking.move` 转出、`gate.measure` 实测下降、`gate.deny` 退运、`slot.resize` 调高容量、`slot.freeze`、`slot.reprice`、`manifest.issue` 以及普通 `booking.reserve` 都会先清扫过期邀请，再按规则补发。`waitlist.sweep`（计划员/站务 `clerk`/`gate`，站务限本场站）可显式执行同一推进，返回 `{expired,issued,skipped}` 明细。
- `waitlist.accept`（仅承运人，按候补 `id` 或邀请 `offerId`）在截止时刻前把暂留转为正式预约，生成 `wl-<候补id>` 的 `Booking`（`waitlist` 指回候补单），报价**沿用邀请锁定的 `quote`**，不按当前费率重估；重复接受已接受的候补返回同一预约。逾期或已被清扫回收时返回 `offer-expired`；无有效邀请返回 `offer-not-issued`。
- `waitlist.reject`（别名 `waitlist.decline`）拒绝当前邀请，`waitlist.abandon`（别名 `waitlist.withdraw`）放弃排队或持有的邀请；二者都立即释放暂留并继续补发下一位。过期邀请由推进过程置为 `expired` 并记录 `confirmation-deadline`，额度发给当前符合资格的下一位；队列无人可兑现时回到普通预约余量。接受与过期回收在同一串行写入事务内按状态机互斥，不会两边占用。
- `slot.reprice`（仅计划员）接收 `slot,priceBook,revision,reason`，把班次切到已发布且当前生效的费率本并推进班次版本。改价后，已发出未接受的邀请和已接受生成的预约仍按各自承诺的报价核对；之后发出的邀请使用新费率。`slot.freeze` 后不再接受新候补登记、也不新发邀请，但已发出的邀请在各自截止时刻内仍可接受。
- 只读看板 `waitlist.board`（别名 `slot.waitlist`；计划员/站务，站务限本场站）返回 `slot,policy,capacity,actual`（实际预约占用）、`holds`（期限内暂留）、`remaining`/`waitable`（扣除实际与暂留后还可承诺/候补的公斤与件数）、`counts` 和 `queue`；每个排队条目带 `eligibility`：`offerable`、`temporarily-skipped`（含 `blocker` 为 `mass-capacity`/`unit-capacity`/`both-capacity` 与中文规则说明）、`wait-order`、`blocked-by-order`、`out-of-scope`，并附 `suggestedSlots`（同线路、同货类、当前放得下的稍后班次）。
- `waitlist.mine`（别名 `waitlist.list`，仅承运人）返回本组织全部候补及其 `entryView`：有效状态、`confirmationValid`、`offer.valid/remainingMs` 与 `expiryReason`；`waitlist.get` 按 id 或邀请 id 查单条（承运人限本组织，站务限本场站）。
- 审计 `verify`/`/audit` 额外核对：每班次“实际预约 + 有效暂留”不超双容量、候补位置唯一、邀请承诺摘要未被篡改且截止时刻合法、已接受候补都对应携带同一锁定报价的正式预约。

### 装车和到站

- `manifest.preview` 显示待查磅单、仓位或跨货件封签重复。发车时起运场站可用 `manifest.issue` 把已核准且入库的货生成一份清单，并可附预览摘要防止使用过时方案。存在未处置到场货时清单整份保留待办。
- `receipt.record` 指明清单号及摘要，每行写运单、接收时间、封签和复磅值。每票接收一次。一行不合法会撤回整次请求。差异要写原因，提交后保留原值。
- `receipt.resolve` 由目的场站不同人员按独立凭证核定采用起运或接收数值。已离站但缺回执或待裁决的货可在 `handover.board` 看到。
- 清单、回执批次、对账按指定受众进入投递箱。受众代理用 `delivery.claim` 获取租约，通过 `delivery.artifact` 查取工件，提交 `delivery.ack` 时须给当前租约和正确摘要。未完成的租约到期后可再领，失败可调用 `delivery.retry` 安排退避。

### 出账

- `bill.issue` 对核收已完成、退运或爽约的货建账单，按预约时锁定的费率与最新核准的量出件。取消不收费。
- `bill.credit` 由另一财务人员持独立凭证冲抵，累计冲抵不能超过原账单。`bill.balance` 可按时点检查有效余额。
- `statement.preview` 按发车清单出件时间选择运单，若仍有未出账的运单，对账不得发布。核完后用 `statement.issue` 携带预览摘要办理；同一承运人已对账区间不得重叠。`statement.get` 返回当时的冻结结果、CSV 和校验值，之后发生的贷项可从现时账单查询。
