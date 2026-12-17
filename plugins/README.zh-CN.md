# 插件

插件是写在本仓库里、运行在 Worker 内的自动化：它响应监控项事件（故障、恢复），并可以安排延时动作，
例如「监控项持续故障 5 分钟后切换某条 Cloudflare DNS 记录」。

代码与配置是分开的：

- **代码**放在这里，每个插件一个目录（`plugins/<插件 id>/index.ts`），并在
  `apps/worker/src/plugins/registry.ts` 注册，随 Worker 一起部署。
- **状态**存在 D1。管理界面（「插件」页面）把它渲染成一块**设置**加一组**条目**（规则），
  可以随时增删改，不需要重新部署，也不需要接触 JSON。

设置放全局共用、保存一次的内容（令牌、密钥名）；每个条目是一条规则，有自己的一组字段。
插件属于项目自身代码，拥有 Worker 的绑定与密钥；密钥必须放在 Worker 密钥里，配置里通过
`secret` 字段只写密钥**名称**。

## 编写插件

1. 新建 `plugins/<your-plugin>/index.ts`：

```ts
import { definePlugin } from '../../apps/worker/src/plugins/api';

export default definePlugin({
  id: 'my-plugin', // 保持稳定；改动等于重置该插件的状态
  name: 'My plugin',
  description: '一句话说明它做什么。',
  locales: {
    'zh-CN': {
      name: '我的插件',
      description: '一句话说明。',
      fields: { monitors: { label: '监控项' }, channel: { label: '通知渠道' } },
    },
  },
  defaultEnabled: false,

  // 保存一次，下面所有条目共用
  settingsFields: [
    { key: 'token_secret', type: 'secret', label: 'Webhook token', default: 'MY_PLUGIN_TOKEN' },
  ],

  // 每个条目 = 一条规则
  entryFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors whose downtime triggers this rule.',
    },
    {
      key: 'after_minutes',
      type: 'number',
      label: 'Wait (minutes)',
      min: 0,
      max: 1440,
      integer: true,
      default: 5,
    },
    {
      key: 'channel',
      type: 'select',
      label: 'Channel',
      section: 'runScheduled',
      optionsFrom: 'channels', // 运行时由 listOptions 提供选项
    },
    {
      key: 'webhook_url',
      type: 'text',
      label: 'Webhook URL',
      section: 'monitorDown', // 显示在「监控项故障时」分组下
    },
  ],

  // 可选：为声明了 optionsFrom 的字段提供可选值
  async listOptions(ctx, input) {
    if (input.key !== 'channels') return [];
    const token = (ctx.env as Record<string, unknown>)[ctx.settings.token_secret];
    if (typeof token !== 'string' || token === '') return []; // 界面自动退回手动输入
    return [
      { value: 'ops', label: 'Ops' },
      { value: 'oncall', label: 'On-call' },
    ];
  },

  hooks: {
    async monitorDown(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        // 同一次 tick 内已经恢复的故障不要安排动作
        if (event.state.status !== null && event.state.status !== 'down') continue;
        await ctx.schedule({
          key: `notify:${entry.id}`,
          afterSec: entry.after_minutes * 60,
          monitorId: event.monitor.id,
          payload: { entry_id: entry.id },
        });
      }
    },
    async monitorUp(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        await ctx.cancel(`notify:${entry.id}`);
      }
    },
  },

  async runScheduled(ctx, run) {
    const payload = run.job.payload as { entry_id?: unknown } | null;
    const entry = ctx.entries.find((item) => item.id === payload?.entry_id);
    if (!entry) return; // 动作还在排队时规则被删掉了
    if (run.state?.status !== 'down') return; // 延时未到就已恢复
    ctx.log(`still down: ${run.monitor?.name}`);
  },
});
```

2. 在 `apps/worker/src/plugins/registry.ts` 注册：

```ts
import myPlugin from '../../../../plugins/my-plugin';
const pluginDefinitions: PluginDefinition[] = [cloudflareDnsFailover, myPlugin];
```

3. 部署后，在「插件」页面启用并配置。

## 接口约定

`definePlugin` 字段：

| 字段                 | 含义                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------- |
| `id`                 | 稳定标识，用于数据库与界面。                                                            |
| `name`               | 显示名；`locales` 可按语言覆盖（`en`、`zh-CN`、`zh-TW`、`ja`、`es`）。                  |
| `description`        | 列表里显示的一两句话。                                                                  |
| `defaultEnabled`     | 新注册的插件是否默认启用，默认 `false`。                                                |
| `timeoutMs`          | 单次钩子/动作的时间预算，默认 10 秒；超时记为插件错误。                                 |
| `settingsFields`     | 全局设置表单（令牌、名称、公共参数），保存一次，插件里是 `ctx.settings`。               |
| `entryFields`        | 每个条目的表单；卡片上出现可增删的条目列表，每条是 `ctx.entries[i]`，带稳定 `id`。      |
| `listOptions`        | 为声明了 `optionsFrom` 的字段提供可选值，可读取当前设置。                               |
| `monitorActions`     | 往每个监控项行菜单（仪表盘的「⋯」按钮）里加的动作项；带 `form` 的动作会先弹配置对话框。 |
| `loadsMonitorAction` | 为该对话框（或只读面板）提供当前值/数据行（按被点击的监控项）。                         |
| `runsMonitorAction`  | 执行上面某个动作；返回 `{ message }` 会以提示形式展示给操作者。                         |

### 配置项（字段类型）

用户不需要接触 JSON：每个字段在界面上渲染成带标签的控件，同一份声明也在运行时负责校验和默认值。
可用的类型：

| 类型       | 界面控件                                       | `ctx.settings` / `ctx.entries` 中的值             |
| ---------- | ---------------------------------------------- | ------------------------------------------------- |
| `text`     | 单行输入框                                     | `string`                                          |
| `textarea` | 多行输入框                                     | `string`                                          |
| `number`   | 数字输入框（`min`、`max`、`step`、`integer`）  | `number`                                          |
| `boolean`  | 复选框                                         | `boolean`（未设置时为 false）                     |
| `select`   | 下拉框（选项来自 `options` 或 `optionsFrom`）  | 所选值                                            |
| `monitor`  | 单个监控项选择器                               | 监控项 id（`number`），或插件提供的项（`string`） |
| `monitors` | 监控项勾选列表                                 | `Array<number \| string>`（`minItems`，默认 1）   |
| `secret`   | 输入框，提示已知的 Worker 密钥名               | `string`，密钥名称                                |
| `rows`     | 可增删的子表单列表（`rowFields` 定义每行字段） | `Array<{ id: string } & 行字段>`                  |

通用选项：`label`、`description`、`default`、`required`（默认必填，除非给了 `default`）、
`placeholder`、`section`。`section` 决定字段在表单里的位置：`general`（默认），或挂在对应钩子下面
—— `monitorDown`、`monitorUp`、`runScheduled`，让设置与它影响的触发/动作放在一起。
`locales[语言].fields` 可以按字段 key 覆盖 `label` 与 `description`，也可以用 `options: { 值: '显示文案' }` 翻译下拉选项。

必填字段没有值时插件不会运行，原因显示在插件行上；已保存的值与字段定义不再匹配时同样会报错。
可选字段没有值时不会出现在配置里。

### 下拉框的动态选项（`optionsFrom` + `listOptions`）

字段的可选值可以由插件在运行时提供：声明 `optionsFrom: '任意 key'`，并实现
`listOptions(ctx, { key })`。管理界面会向 Worker 请求这个 key：

- 插件返回选项时渲染成下拉框（例如用已配置的令牌列出 Cloudflare 账号下的区域，或实时拉取渠道列表）；
- 返回空时界面退回手动输入并给出提示（例如令牌还没配置）——只有想让界面显示原因时才抛错；
- 对 `monitor` / `monitors` 字段，返回的选项会**追加在真实监控项后面**，插件因此可以往监控项下拉里
  加自己的项（值请用非数字，如 `"all-monitors"`），这些项在 `ctx.entries` 里是字符串。

字段还可以依赖同一表单里的其它字段：声明 `optionsContext: ['account_id']` 后，这些字段当前的值会作为
`input.context` 传给钩子（例如：按规则选中的账号列出该账号的区域）。上下文来自界面输入，请当作不可信提示；
真正重要的东西（如令牌）仍然从 `ctx.settings` 里取。

钩子：

- `monitorDown(ctx, event)` — 故障开始（监控项被确认故障）。
- `monitorUp(ctx, event)` — 故障结束：恢复，或管理员暂停了监控项（此时 `event.state.status === 'paused'`）。
- `runScheduled(ctx, run)` — 执行 `ctx.schedule` 排队的到期动作。

- `loadsMonitorAction(ctx, input)` — 带 `form` 的动作被打开时调用：返回 `{ values }` 作为对话框的初值
  （该监控项还没有配置时返回 `{}` 或不返回，让字段默认值生效）。声明 `panel` 而不是 `form` 的动作返回
  `{ panel: { rows, columns? } }`——界面会把它们渲染成只读表格（日志、报表），没有可提交的内容。可选；
  不实现则对话框从空开始、面板没有数据。
- `runsMonitorAction(ctx, input)` — 操作者在监控项行菜单里点了你声明的 `monitorActions`。`input` 带上
  `key`、被点的 `monitor`、它当前的 `state`、界面 `locale`，带 `form` 的动作还会带上对话框校验后的
  `values`；返回 `{ message: '…' }` 会以提示展示。只有启用中的插件才会出现在菜单里。
- 需要写配置的动作（例如按监控项配置的对话框）用 `await ctx.setEntries(nextEntries)` 保存——它替换插件的
  规则列表（`settings` 不动），设置页下次加载即可看到结果。

`ctx`（插件上下文）：

| 字段           | 含义                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `env`          | Worker 绑定与密钥。按名称读取密钥，绝不要把密钥写进配置。            |
| `now`          | 当前时间（epoch 秒）。                                               |
| `settings`     | 全局设置（未填写的字段由默认值补齐）。                               |
| `entries`      | 已配置的条目（规则），每条都有稳定的 `id`。                          |
| `log(message)` | 写日志，自动带上插件 id 前缀。                                       |
| `kv`           | `get/set/del`，每个插件独立的 JSON 暂存区（上次的 DNS 值、指纹等）。 |
| `schedule()`   | 排队一个延时动作；同 key 会替换未执行的动作而不是叠加。              |
| `cancel()`     | 按 key 取消未执行的动作。                                            |

`event` 包含 `monitor`、`state`（监控项当前状态）、`outage`（原始中断）、`incident`（关联事件，可能为空）
与 `durationSec`。

## 需要了解的语义

- 执行器每个 tick（每分钟）查看自上次以来新开始或结束的中断，先调用故障钩子，再调用恢复钩子。
  首次运行只记录游标，因此启用插件不会回放历史故障。
- 条目的 `id` 由界面生成并保持稳定：任务 key 请用 `entry.id`，这样增删/调整条目不会串掉待执行的动作；
  动作执行时要重新从 `ctx.entries` 里取条目，因为期间规则可能已被修改或删除。
- 如果某个 tick 被重试，同一个事件可能触发两次钩子，请保持钩子幂等（`ctx.schedule` 与示例插件的
  恢复逻辑本身就是幂等的）。
- 动作只执行一次；失败会以 1–3 分钟退避重试，之后标记为失败。尝试次数与错误会显示在
  「最近动作」里，也可以在那里手动取消待执行的动作。
- 停用插件会取消它的待执行动作，停用之后不会再触发。
- 动作历史保留 30 天。

## 内置插件：Cloudflare DNS 故障切换

`cloudflare-dns-failover` 让 DNS 记录跟随监控项，方式是**主动探测**流量可以切到哪里，而不是相信一个固定的备用值：

- **设置**：多个命名 Cloudflare 账号，每个账号一行——名称 + 存放该账号 API 令牌的 Worker 密钥名。
- **条目**：每条规则覆盖若干监控项，并指定要切换的记录名（`record_name`，例如 `app.example.com`），以及一组
  **候选地址**——每个候选是一个 IP 或主机名，加上端口和路径。持续故障 `after_minutes` 分钟后，会真的逐个探测
  候选（各发一次请求，按期望状态码列表和可选的正则校验响应），**最快且健康**的那个胜出：候选是 IP 时写成
  A/AAAA 记录，是主机名时写成 CNAME。不需要选区域或记录类型——区域由记录名自动识别，类型随获胜候选决定。
  恢复后切回原来的值和类型（监控项被暂停、或切换期间有人手动改过记录，则不动）。
- **监控项菜单**：每个监控项行的「⋯」菜单里有三项——「配置 DNS 切换」（对话框，给这个监控项新建规则或
  修改已有的那条）、「检查 DNS 记录」（显示当前记录值，并实时探测每个候选）和「查看切换记录」（最近的
  切换、恢复与失败记录，含时间与详情，最新在上；存在插件自己的 key 存储里，保留最近 40 条）。

使用步骤：

1. 为每个账号创建有 **DNS 编辑**权限的 Cloudflare API Token，分别存为 Worker 密钥（例如
   `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_API_TOKEN_BACKUP`）：

   ```sh
   pnpm --filter @uptimer/worker exec wrangler secret put CLOUDFLARE_API_TOKEN
   ```

2. 启用插件，在设置里为每个账号添加一行（名称 + 密钥名）。
3. 为每条记录添加一个条目，列出候选地址以及怎样算探测成功。

## 测试插件

Worker 测试使用内存 D1。可以参考 `apps/worker/test/cloudflare-dns-failover.test.ts`（用 mock 的
`fetch` 驱动 `runPluginPass`，含 `listOptions`），以及 `apps/worker/test/plugin-runner.test.ts`
（执行器契约：设置、条目、动态监控项、默认值）。
