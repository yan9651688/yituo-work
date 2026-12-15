# 一次任务怎样运行

用户先问库存，随后换模型追问。会话记录、项目记忆和当前权限仍由本机的工作进程管理。工作进程把相关历史和适用的记忆整理到新请求里，让新模型接着做。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.png" />
  <img src="./assets/architecture-light.png" alt="桌面工作台经主进程进入任务引擎。上方管理会话和记忆，右侧控制本机工具，下方选择连接并请求模型。" />
</picture>

[下载交互架构图](https://github.com/yan9651688/yituo-work/releases/download/v1.2.1/Work-1.2.1-architecture.zip) · [English diagram](./assets/architecture-en-light.png) · [1.2.1 代码快照](https://github.com/yan9651688/yituo-work/tree/adde041419e42ed54b69b441807cbc82e72fea12)

图中的箭头表示调用或读写关系。工具结果再回到同一个任务引擎。会话整理、模型调度和权限检查都在本机进行，模型请求才会送往所选服务。客户端也会为登录、查询模型目录和价格等功能连接相关服务。

## 从请求到结果

| 环节 | 谁负责 | 关键行为 |
| --- | --- | --- |
| 提交任务 | [工作台](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/renderer/stores/workbench.ts#L776-L849) 和 [预加载接口](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/preload/index.ts#L30-L43) | 将草稿、附件、模型选择和当前会话一起交给主进程。 |
| 选定连接 | [主进程](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/main/index.ts#L787-L842) | 按项目与会话定位工作目录、模型和连接。凭据不写入会话的模型选择记录。 |
| 启动任务 | [进程宿主](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/main/worker-host.ts#L41-L53) 和 [工作进程](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/main/agent-worker.ts#L343-L366) | 把工作交给独立的 `utilityProcess`。按会话获取引擎，分别处理新任务和中断续作。 |
| 请求模型 | [上下文组装](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L833-L856) 和 [协议适配](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/providers.ts#L788-L800) | 按所选端点发送 Responses、Messages 或 Chat Completions 请求。 |
| 执行操作 | [工具权限](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L1259-L1288) 和 [审批复核](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L1318-L1350) | 根据任务范围和本机策略执行、等待确认或拒绝。 |
| 留存结果 | [本地会话](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/session.ts#L247-L265) 和 [逐次用量](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L987-L1001) | 追加消息、执行回执和模型用量，支持之后追溯原文与实际用量。 |

## 四个工具怎样够用

[`read`、`write`、`edit`、`bash`](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/tools.ts#L1000-L1007) 分别负责读取、新建或覆盖、精确替换、运行命令。列目录和分页读取都归入 `read`。会话切换、长期记忆、摘要和调度由客户端处理，无需为每项功能再发一份工具定义。

| 本轮范围 | 模型能收到的工具 | 本机如何执行 |
| --- | --- | --- |
| 常规任务 | 至多四个 | 新安装默认在写入、编辑和运行命令前确认。 |
| 只读 | `read` | 禁止改文件和执行命令。工作区外访问另受审批策略限制。 |
| 明确要求不用工具 | 无 | 即使收到工具调用也不执行。 |

[范围判断](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/context.ts#L9-L33) 识别明确句式。例如在任务开头标明「只读：」，或单独写一句「不要使用工具」。自然语言有多种说法，任意改写未必被识别。当前任务里，主模型的计划不能放宽用户设下的范围，插入的新限制在审批返回后还会复核。选择全自动会跳过相应的确认。命令使用本机账号权限，独立工作进程不提供命令沙箱。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/work-approval-dark.png" />
  <img src="./assets/work-approval.png" alt="本地模拟网关演示编辑前的代码差异和允许、拒绝操作" />
</picture>

上图用本地模拟网关演示编辑审批。

## 主模型何时分工

1. [本机筛选](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/router.ts#L103-L150) 先考虑连接选择和健康状态，再看能力与参考价格。手动模式沿用指定模型。智能调度对简单问题直接分流，少数难判断的请求才额外分类。
2. [主模型计划](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L646-L705) 可选择自己做，或向合适的执行模型交付任务。客户端[解析计划](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/router.ts#L345-L357)，检查执行角色、工具范围、验收条件，并将委派轮数限制在 1 至 6 轮。计划不可用时由主模型处理。
3. 如果执行模型连续两轮工具全部失败、用完委派轮数或缺少需要的证据，主模型可以[接手](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/agent.ts#L1175-L1217)。达到总上限时，待核验事项可留到用户继续任务时再处理。

两条连接可以提供同一型号。自动执行遇到同一型号同时担任主、辅角色时，[主模型选择优先](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/connections.ts#L11-L20)。精估和自动模式下点「压缩」分别使用[辅助连接](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/src/main/index.ts#L247-L257)。已选辅助连接被移除时，精估停止，压缩可用本地摘要。手动模式点「压缩」优先沿用当前会话选择。调度仍可选择其他合适型号，固定某个型号的连接不会锁住整轮的所有请求。

## 换模型时带走什么

[会话](../packages/core/src/session.ts) 把原始消息和操作写入本机 JSONL。切模型时，[历史整理](../packages/core/src/context.ts) 和 [协议转换](../packages/core/src/transform.ts) 会配对工具调用与返回值，移除目标协议无法使用的思考片段，给纯文本模型提供图片说明。

同一轮读到相同位置的同一份长文本，保留首次全文，后续发送短引用。读到新内容时发送新值并标明变化。压缩会话后仍能在本机查看旧消息。摘要、接手和重试会增加请求，效果见[输入量对照](./request-budget.md)。

| 内容 | 使用范围 | 控制方式 |
| --- | --- | --- |
| 工作记忆 | 当前会话的目标、约束和进度 | 编辑目标和下一步，或生成可复核的交接草稿。 |
| 项目约定 | 相同项目 | 按项目路径筛选，和全局偏好分开管理。 |
| 全局偏好 | 多个项目 | 默认先确认，也能设为自动记住或暂停使用。 |

长期记忆[按范围筛选和排序](https://github.com/yan9651688/yituo-work/blob/adde041419e42ed54b69b441807cbc82e72fea12/packages/core/src/memory.ts#L348-L379)，适用内容会随请求发给所选服务。暂停会停止后续采集与注入。它不会清空会话里已经存在的消息，也无法收回已发送的内容。

## 复查与更新

- [打包端到端测试](../tests/e2e/connection-choice.spec.ts) 使用两个可区分的本地网关，核对同名模型切换、精估与摘要的真实请求去向。
- [线上实测](./live-validation.md) 记录起始配置与实际调用路径。额外复测与正式分数分开。
- [架构数据](../design/architecture.json) 为每个节点附上代码位置，固定到提交 `adde041`。更新代码后，先核对定位、调用关系和版本，再运行 `bun design/render-architecture.tsx` 生成中英文浅深色图。需要已安装项目依赖和 Chrome 或 Playwright Chromium。
- 交互版使用 Archify 3.0.1 从相同节点和连接生成。解压后打开 `yituo-work.html`，可切换视图并从节点跳转到对应源码。离线可看图，打开 GitHub 源码需要联网。
