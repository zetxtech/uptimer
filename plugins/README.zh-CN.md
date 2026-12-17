# 插件

插件是写在本仓库里、运行在 Worker 内的自动化：它响应监控项事件（故障、恢复），并可以安排延时动作，
例如「监控项持续故障 5 分钟后切换某条 Cloudflare DNS 记录」。

代码与配置是分开的：

- **代码**放在这里，每个插件一个目录（`plugins/<插件 id>/index.ts`），并在
  `apps/worker/src/plugins/registry.ts` 注册，随 Worker 一起部署。
- **状态**（开关、配置、待执行动作）存在 D1，因此开关和改配置都不需要重新部署；管理界面在
  「插件」页面里操作。

插件属于项目自身代码，拥有 Worker 的绑定与密钥。密钥必须放在 Worker 密钥里，配置里通过
`secret` 字段只写密钥**名称**，绝不能把密钥值存进数据库。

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
      fields: { monitors: { label: '监控项', description: '哪些监控项触发它。' } },
    },
  },
  defaultEnabled: false,
  configFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors whose downtime triggers this plugin.',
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
      options: [
        { value: 'ops', label: 'Ops' },
        { value: 'oncall', label: 'On-call' },
      ],
      default: 'ops',
    },
    {
      key: 'webhook_url',
      type: 'text',
      label: 'Webhook URL',
      section: 'monitorDown', // 显示在「监控项故障时」分组下
    },
    {
      key: 'token_secret',
      type: 'secret',
      label: 'Webhook token',
      default: 'MY_PLUGIN_TOKEN',
    },
  ],

  hooks: {
    async monitorDown(ctx, event) {
      const config = ctx.pluginConfig;
      if (!config.monitors.includes(event.monitor.id)) return;
      // 同一次 tick 内已经恢复的故障不要安排动作
      if (event.state.status !== null && event.state.status !== 'down') return;
      await ctx.schedule({
        key: `notify:${event.monitor.id}`,
        afterSec: config.after_minutes * 60,
        monitorId: event.monitor.id,
      });
    },
    async monitorUp(ctx, event) {
      await ctx.cancel(`notify:${event.monitor.id}`);
    },
  },

  async runScheduled(ctx, run) {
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

| 字段             | 含义                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| `id`             | 稳定标识，用于数据库与界面。                                            |
| `name`           | 显示名；`locales` 可按语言覆盖（`en`、`zh-CN`、`zh-TW`、`ja`、`es`）。  |
| `description`    | 列表里显示的一两句话。                                                  |
| `defaultEnabled` | 新注册的插件是否默认启用，默认 `false`。                                |
| `timeoutMs`      | 单次钩子/动作的时间预算，默认 10 秒；超时记为插件错误。                 |
| `configFields`   | 配置表单（见下）。界面按它渲染控件，`ctx.pluginConfig` 也由它推导类型。 |

### 配置项（configFields）

用户不需要接触 JSON：每个配置项在界面上渲染成带标签的控件，同一份声明也在运行时负责校验和默认值。
可用的类型：

| 类型       | 界面控件                                      | `ctx.pluginConfig` 中的值        |
| ---------- | --------------------------------------------- | -------------------------------- |
| `text`     | 单行输入框                                    | `string`                         |
| `textarea` | 多行输入框                                    | `string`                         |
| `number`   | 数字输入框（`min`、`max`、`step`、`integer`） | `number`                         |
| `boolean`  | 复选框                                        | `boolean`（未设置时为 false）    |
| `select`   | 由 `options` 生成的下拉框                     | 所选选项值                       |
| `monitor`  | 单个监控项选择器                              | 监控项 id（`number`）            |
| `monitors` | 监控项勾选列表                                | `number[]`（`minItems`，默认 1） |
| `secret`   | 输入框，提示已知的 Worker 密钥名              | `string`，密钥名称               |

通用选项：`label`、`description`、`default`、`required`（默认必填，除非给了 `default`）、
`placeholder`、`section`。`section` 决定配置项出现在插件卡片的哪个分组：`general`（默认），
或者挂在对应钩子下面 —— `monitorDown`、`monitorUp`、`runScheduled`，让设置与它影响的触发/动作放在一起。
`locales[语言].fields` 可以按字段 key 覆盖 `label` 和 `description`。

必填字段没有值时插件不会运行，原因会显示在插件行上；已经保存的值与字段定义不再匹配（例如改过定义）时
同样会报错。可选字段没有值时不会出现在 `ctx.pluginConfig` 中。

钩子：

- `monitorDown(ctx, event)` — 故障开始（监控项被确认故障）。
- `monitorUp(ctx, event)` — 故障结束：恢复，或管理员暂停了监控项（此时 `event.state.status === 'paused'`）。
- `runScheduled(ctx, run)` — 执行 `ctx.schedule` 排队的到期动作。

`ctx`（插件上下文）：

| 字段           | 含义                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `env`          | Worker 绑定与密钥。按名称读取密钥，绝不要把密钥写进配置。            |
| `now`          | 当前时间（epoch 秒）。                                               |
| `pluginConfig` | 已校验的配置（未填写的字段由默认值补齐）。                           |
| `log(message)` | 写日志，自动带上插件 id 前缀。                                       |
| `kv`           | `get/set/del`，每个插件独立的 JSON 暂存区（上次的 DNS 值、指纹等）。 |
| `schedule()`   | 排队一个延时动作；同 key 会替换未执行的动作而不是叠加。              |
| `cancel()`     | 按 key 取消未执行的动作。                                            |

`event` 包含 `monitor`、`state`（监控项当前状态）、`outage`（原始中断）、`incident`（关联事件，可能为空）
与 `durationSec`。

## 需要了解的语义

- 执行器每个 tick（每分钟）查看自上次以来新开始或结束的中断，先调用故障钩子，再调用恢复钩子。
  首次运行只记录游标，因此启用插件不会回放历史故障。
- 如果某个 tick 被重试，同一个事件可能触发两次钩子，请保持钩子幂等（`ctx.schedule` 与示例插件的
  恢复逻辑本身就是幂等的）。
- 动作只执行一次；失败会以 1–3 分钟退避重试，之后标记为失败。尝试次数与错误会显示在
  「最近动作」里，也可以在那里手动取消待执行的动作。
- 停用插件会取消它的待执行动作，停用之后不会再触发。
- 动作历史保留 30 天。

## 内置插件：Cloudflare DNS 故障切换

`cloudflare-dns-failover` 在指定监控项持续故障超过设定时间后，把一条 Cloudflare DNS 记录切到备用值；
恢复后切回（切换前的值存在插件的 key 存储里；监控项被暂停时不会切回）。

使用步骤：

1. 创建对该区域有 **DNS 编辑**权限的 Cloudflare API Token，存为 Worker 密钥（默认名称
   `CLOUDFLARE_API_TOKEN`，可在表单里改名）：

   ```sh
   pnpm --filter @uptimer/worker exec wrangler secret put CLOUDFLARE_API_TOKEN
   ```

2. 启用插件并在表单里填写：监控项、持续故障时长、zone id、完整记录名、备用值、恢复后是否切回。

## 测试插件

Worker 测试使用内存 D1。可以参考 `apps/worker/test/cloudflare-dns-failover.test.ts`（用 mock 的
`fetch` 驱动 `runPluginPass`）与 `apps/worker/test/plugin-runner.test.ts`（执行器本身的契约，
包含字段声明如何变成 `ctx.pluginConfig`）。
