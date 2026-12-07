# 冬日市集联营台

多家柜台共同参加市集，商品按进货批次售卖，饮品随单发放循环杯。顾客在原店取货，可以在本站活动内的其他归还站退杯。经营方、退杯点和洗消站各自记录实物和收退凭证，主管在闭场时检查未完成的订单、杯具、召回、押金和经营款。

## 启动

使用 Node.js 22.16 以上的 22.x 版本。依赖随锁定文件准备。执行 `npm run build` 编译，`npm test` 检查正常办理和失败回滚，`npm run acceptance` 演练从开市收款、重启、异站退杯到清算闭场的业务过程。

运行前设置 `MARKET_ACCOUNTS` 指向仓库外的账号设置文件，`MARKET_DATABASE` 指向独立的 SQLite 文件，执行 `node dist/src/main.js`。服务默认监听 `127.0.0.1:8080`，可设置 `HOST` 和 `PORT`。由部署环境的 HTTPS 入口提供远程访问。

账号设置为 JSON 数组。每项含 `key` 和 `actor`。键使用 32 至 128 位随机字母、数字、连字符或下划线，通过授权请求头 `Bearer` 提交。身份对象包括 `id`、`role` 和 `scope`。角色 `manager` 的范围为 `all`；`vendor`、`return-desk`、`wash-desk` 分别绑定本站与登记的经办人。所有金额以分为单位，时间使用 Unix 纪元分钟。

## 办理

向 `POST /v1/commands` 发送 `id`、`action` 和 `data`。办理单号在数据库内唯一。重送原身份、操作和参数时返回第一次成功的回执。因状态冲突而失败的操作不占用单号。回执内的版本可用于下次修改。请求身份和业务时刻由服务取得。系统记录商户提供的收退凭证，不向外部资金渠道发请求。

| 办理 | 参数 |
| --- | --- |
| `create-market` | `marketId, name, starts, ends` |
| `add-station` | `stationId, marketId, name, kind, operator`，种类为 `vendor`、`return`、`wash` |
| `add-plan` | `planId, marketId, kind, deposit, graceMinutes, washLimit` |
| `add-damage-standard` | `standardId, marketId, kind, noticeRef, rules`，`rules` 每项含 `part`（`rim` 杯口、`lid` 杯盖、`body` 杯身）、`grade`、`deduction`（分）、`quarantine`（是否须隔离），三部位均须有等级 |
| `market-rate` | `marketId, commissionBps`，开市后费率冻结 |
| `open-market`、`close-market` | `marketId` |
| `register-cups` | `stationId, kind, cupIds` |
| `start-transfer` | `transferId, source, target, cupIds` |
| `receive-transfer` | `transferId, revision, cupIds`，实收清单必须吻合 |
| `cancel-transfer` | `transferId, revision, reason` |
| `relocate-inventory` | `cupId, stationId, revision, reason, verifiedCycles` |
| `issue-cup` | `loanId, stationId, cupId, customerRef, paymentId, paymentRef`；发杯时把该杯型当前有效的成色标准快照进借用 |
| `return-cup` | 不带 `condition` 时维持原流程：核对杯号后整笔退押。带 `condition` 时另含 `conditionId`（可省略，默认取办理单号）与 `parts`，每项 `part`、`grade`、`note?`，必须覆盖杯口、杯盖、杯身且等级命中发杯时快照的标准 |
| `forfeit-loan` | `loanId, revision, paymentId, reference, reason` |
| `apply-review` | `reviewId, loanId, revision, customerRef, reason`，由原归还站经办人或主管登记顾客复议 |
| `decide-review` | 主管裁决：`reviewId, revision, decision`（`uphold` 维持、`release` 全额放行、`partial` 部分维持）、`reason`；`partial` 另需 `upheldCents`；放行余额大于零时需 `stationId`（实际补退款办理站）、`refundId`、`refundRef`；维持金额按原归还站登记扣减流水，可选 `deductId`、`deductRef`、`finding`。动作别名 `resolve-review`、`settle-review`、`review-refund` |
| `start-wash` | `batchId, stationId, cupIds` |
| `finish-wash` | `batchId, revision, outcomes`，每项含 `cupId`、`result`，隔离时附 `reason` |
| `isolate-cup` | `incidentId, cupId, revision, reason` |
| `resolve-incident` | `incidentId, revision, outcome`，选择 `repair` 或 `retire` |
| `add-product` | `productId, stationId, name, cents, cupKind`，无配套杯时用 `null` |
| `set-product` | `productId, revision, cents, active` |
| `receive-lot` | `lotId, productId, quantity, expiresAt` |
| `withdraw-lot` | `lotId, revision, quantity, reason` |
| `pay-order` | `orderId, stationId, customerRef, saleRef, paidCents, lines, cups`。商品行含 `productId, revision, quantity`，杯具行含 `cupId, loanId, paymentId, paymentRef` |
| `collect-order` | `orderId, revision, customerRef` |
| `cancel-order` | `orderId, revision, refundRef, reason` |
| `recall-lot`、`acknowledge-contact`、`close-recall` | 分别需要 `recallId, lotId, revision, reason`，`recallId, revision, orderId, note` 及 `recallId, revision` |
| `sign-closing` | `closingId, stationId, from, until, counted, expectedPayments` |
| `issue-merchant-bill` | `billId, stationId, from, until, references, expectedPayable` |

已有库存优先分配最早到期的批次。售卖时冻结成交价格与来源批次，随单出杯和押金与商品一同成功或回滚。尚未取货的订单只有在所有批次有效、配套杯仍在借时才可交货。取消订单前先结清杯具押金。退回过期或召回来源的商品数量留在撤下账中。已取货的召回单需要登记联络，未取货的受影响订单须先取消。

归还时核对顾客凭证和杯号，退款归现场办理站。逾期由主管凭依据结清，押金没收计入责任完结但不重复记现金。杯具归还后需完成调拨、洗消和实物验收才回到可售库存。通过洗消却达到循环上限的杯具也进入隔离。

成色与暂扣按以下口径办理：成色标准必须在借用前登记并写明告知凭证，发杯时把当时有效的标准（含各部位等级与扣减额）快照到借用单；归还登记的三个部位等级只能取该快照内的等级，暂扣额为标准扣减之和且不超过押金。登记后立即把无争议余额作为首笔退款付给顾客，暂扣余额形成不可改写的成色登记与待复议款项；标记须隔离的等级同时开立异常单并把杯具置为隔离，其余杯具进入脏杯待洗。押金是否退尽不替代实物判断：退款流程不改变杯具的洗消、隔离与修复/报废路径，复议期间杯具后来修复或报废只追加实物事件，不回写收杯时的成色。

顾客可对暂扣余额申请一次复议。裁决时维持的部分在原归还站登记 `deduct` 扣减流水（不发生现金付出），放行的部分由主管指定的实际办理站登记新的 `refund` 追加退款；追加退款只能针对尚未结清的暂扣余额，重复提交旧退款流水或回单会被流水号、凭证号和押金合计上限拒绝，重送同一办理单号仍返回第一次回执。原归还站已签账的，原结算单及其清单保持不变，扣减与补退款按各自发生时间进入后续账期，主管可经复议台、押金结算和杯具时间线查回原押金流水、告知标准、成色登记与裁决依据。每笔押金恒满足：押金 = 各笔退款之和 + 扣减之和 + 没收之和。

押金按实际收退站结账，商品款按经营方结算。签发前确认流水清单和区间。计算佣金时按结算区间内商品款净额取整，退款可以形成负数。查询时间窗口使用左闭右开。

## 查询

`GET /health` 检查服务连通性，业务接口需要有效身份。

- `/v1/stations/{id}/inventory`、`/products`、`/pickup` 查看本站实物、商品批次与取货。
- 同一站点下的 `/transfers?pending=true`、`/wash` 和 `/recalls` 查询调拨、洗消和召回。
- 同一归还站下的 `/return-desk`（别名 `/review-desk`）把工作清单分为 `physical`（本站在库的脏杯、隔离杯及关联异常单）与 `money`（尚未裁决的成色暂扣，`kind` 为 `physical-and-money` 或 `money-only`，并给出 `counts` 与暂扣金额）。
- 同一站点下的 `/closing?from=0&until=120`、`/preview-bill?from=0&until=120` 和 `/bills` 查询收退对账与经营方账单；签账与预览的汇总含 `deductions` 扣减额。
- `/v1/orders/{id}/receipt?customer=编号` 和 `/v1/loans/{id}/status?customer=编号` 查看成交及押金；`/v1/loans/{id}/settlement?customer=编号` 返回该笔押金的全部流水、成色登记、复议单与 `refunded+deducted+forfeited` 闭合结果。
- `/v1/markets/{id}/overview`、`/handover`、`/overdue`、`/cash`、`/check-sales`、`/reconcile` 查看主管工作台；`/v1/markets/{id}/reviews` 是复议台，可查回原押金凭证、借用时告知的标准、三部位成色、裁决与杯具当前状态；`/v1/markets/{id}/deposits` 逐笔列出押金最终款项之和与全市场平衡情况（主管或本市集归还站经办人可查）。
- 同一市集下的 `/sales?from=0&until=120` 和 `/flows?from=0&until=120&width=30` 可按期间统计。
- `/v1/cups/{id}/timeline?from=0&until=120`、`/v1/lots/{id}/timeline` 及 `/v1/journal?after=0&limit=50` 提供原实物路径、交易和办理记录。

服务层将业务处理放在同一写事务中。商品目录、库存、销售、履约和收退签账各自对业务状态拥有独立的判断。
